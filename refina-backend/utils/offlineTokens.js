
 // refina-backend/utils/offlineTokens.js
 //
 // Application-only Shopify API authentication.
 // Uses Shopify's official SDK for assertion signing
 // and short-lived access token acquisition.
 //
 // Independent of merchant onboarding, billing,
 // Firestore session storage and Bootstrap.

import { readFileSync } from "node:fs";
import { createPrivateKey, webcrypto } from "node:crypto";

const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

/**
 * Create an independent application-only credential manager.
 */
export function createOfflineTokenManager(shopify) {
  const cache = new Map();
  const pending = new Map();

  let privateKeyPromise;

  function normalizeShop(input) {
    const shop = String(input || "").trim().toLowerCase();

    if (!/^[a-z0-9-]+\.myshopify\.com$/.test(shop)) {
      throw new Error("Invalid Shopify store domain");
    }

    return shop;
  }

  async function loadPrivateKey() {
    const keyPath = process.env.SHOPIFY_PRIVATE_KEY_PATH;

    if (!keyPath) {
      throw new Error("SHOPIFY_PRIVATE_KEY_PATH is not configured");
    }

    const pem = readFileSync(keyPath, "utf8");

    const der = createPrivateKey(pem).export({
      type: "pkcs8",
      format: "der"
    });

    return webcrypto.subtle.importKey(
      "pkcs8",
      der,
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256"
      },
      false,
      ["sign"]
    );
  }

  async function getPrivateKey() {
    if (!privateKeyPromise) {
      privateKeyPromise = loadPrivateKey().catch((error) => {
        privateKeyPromise = undefined;
        throw error;
      });
    }

    return privateKeyPromise;
  }

  function isUsable(session, shop) {
    return Boolean(
      session?.accessToken &&
      session.shop === shop &&
      session.isOnline === false &&
      session.expires instanceof Date &&
      session.expires.getTime() >
        Date.now() + EXPIRY_BUFFER_MS
    );
  }

  async function acquireSession(shop) {
    const kid = process.env.SHOPIFY_PRIVATE_KEY_ID;

    if (!kid) {
      throw new Error("SHOPIFY_PRIVATE_KEY_ID is not configured");
    }

    const privateKey = await getPrivateKey();

    const assertion = await shopify.auth.createClientAssertion({
      shop,
      kid,
      privateKey
    });

    const { session } = await shopify.auth.clientCredentials({
      shop,
      clientAssertion: assertion
    });

    if (!isUsable(session, shop)) {
      throw new Error("Invalid application-only Shopify session");
    }

    return session;
  }

  async function getApplicationSession(shopInput) {
    const shop = normalizeShop(shopInput);

    // Remove expired entries from the temporary cache.
    for (const [domain, session] of cache) {
      if (!isUsable(session, domain)) {
        cache.delete(domain);
      }
    }

    const cached = cache.get(shop);

    if (isUsable(cached, shop)) {
      return cached;
    }

    // Reuse an acquisition already in progress for this store.
    if (pending.has(shop)) {
      return pending.get(shop);
    }

    const request = acquireSession(shop)
      .then((session) => {
        // Do not restore credentials invalidated during acquisition.
        if (pending.get(shop) !== request) {
          throw new Error("Application session invalidated");
        }

        cache.set(shop, session);
        return session;
      })
      .finally(() => {
        if (pending.get(shop) === request) {
          pending.delete(shop);
        }
      });

    pending.set(shop, request);

    return request;
  }

  function invalidateApplicationSession(shopInput) {
    const shop = normalizeShop(shopInput);

    cache.delete(shop);
    pending.delete(shop);
  }

  return {
    getApplicationSession,
    invalidateApplicationSession
  };
}
