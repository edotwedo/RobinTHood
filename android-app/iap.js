// RobinTHood Pro via Google Play Billing 8 (react-native-iap 14 / OpenIAP). Ported 12-17 from the tested
// src/iap.ts of the 0.3.0 tree (session-owned listeners, revision-guarded restore, acknowledge every paid buy).
// Pro is granted ONLY when Google Play reports a "purchased" state for our SKU. Every failure path returns
// "not Pro"; nothing here ever grants Pro by default. Android only: on iOS every call reports "unavailable".
import { Platform } from 'react-native';

export const IAP_PRODUCT_ID = 'robinthood_pro_lifetime';
export const billingSupported = Platform.OS === 'android';

let iap = null; // loaded lazily so iOS / tests never touch the native module
function lib() {
  if (!iap) iap = require('react-native-iap');
  return iap;
}

let connected = false;
let generation = 0;       // each startBilling call is a session; stale cleanup must not tear down a newer one
let purchaseRevision = 0; // bumped on every paid purchase event, so an older restore cannot revoke it

export function isOurs(p) {
  const ids = p?.ids?.length ? p.ids : [p?.productId];
  return ids.includes(IAP_PRODUCT_ID);
}
export function isOurPaidPurchase(p) {
  return isOurs(p) && p.purchaseState === 'purchased';
}

// Google refunds unacknowledged purchases after 3 days, so acknowledge every paid one.
async function acknowledge(p) {
  if (p.platform === 'android' && p.isAcknowledgedAndroid) return;
  try {
    await lib().finishTransaction({ purchase: p, isConsumable: false });
  } catch (err) {
    console.warn('[iap] acknowledge failed; will retry on next launch', err);
  }
}

async function ensureConnection() {
  if (connected) return;
  if (!billingSupported) throw new Error('Google Play billing is only available on Android.');
  connected = await lib().initConnection();
  if (!connected) throw new Error('Could not connect to Google Play billing.');
}

/** Connect and watch for purchases that complete later (pending payments, other devices).
 * onEntitlement(true) when Pro is owned; onEntitlement(false) only when Play answered "not owned"
 * (refunded / revoked / never bought). A network or billing error leaves the state alone. */
export async function startBilling(onEntitlement) {
  const session = ++generation;
  let closed = false;
  const isCurrent = () => !closed && session === generation;
  try {
    await ensureConnection();
  } catch (err) {
    console.warn('[iap] billing unavailable', err?.message);
    return () => {};
  }
  const { purchaseUpdatedListener, purchaseErrorListener, ErrorCode } = lib();
  const subscriptions = [
    purchaseUpdatedListener(async (p) => {
      if (!isCurrent() || !isOurPaidPurchase(p)) return;
      purchaseRevision++;
      await acknowledge(p);
      if (isCurrent()) onEntitlement(true);
    }),
    purchaseErrorListener((e) => {
      if (e.code !== ErrorCode.UserCancelled) console.warn('[iap] purchase error', e.code, e.message);
    }),
  ];
  restorePurchases().then((restored) => {
    if (isCurrent() && !restored.error) onEntitlement(restored.isPro);
  });
  return () => {
    if (closed) return;
    closed = true;
    subscriptions.forEach((s) => s.remove());
    if (session === generation && connected) {
      connected = false;
      lib().endConnection().catch(() => {});
    }
  };
}

/** Play's localized price for Pro (e.g. "$4.99"), or null if the product isn't reachable. */
export async function proPrice() {
  try {
    await ensureConnection();
    const products = (await lib().fetchProducts({ skus: [IAP_PRODUCT_ID], type: 'in-app' })) ?? [];
    const p = products.find((x) => x.id === IAP_PRODUCT_ID);
    return p?.displayPrice ?? null;
  } catch {
    return null;
  }
}

/** -> { status: 'purchased' | 'pending' | 'submitted' | 'cancelled' } or { status: 'failed', error } */
export async function requestPurchase() {
  const { fetchProducts, requestPurchase: iapRequestPurchase, ErrorCode } = billingSupported ? lib() : {};
  try {
    await ensureConnection();
    const products = (await fetchProducts({ skus: [IAP_PRODUCT_ID], type: 'in-app' })) ?? [];
    if (!products.some((p) => p.id === IAP_PRODUCT_ID)) {
      return { status: 'failed', error: 'RobinTHood Pro is not available in the Play Store yet.' };
    }
    const result = await iapRequestPurchase({ request: { google: { skus: [IAP_PRODUCT_ID] } }, type: 'in-app' });
    const purchases = Array.isArray(result) ? result : result ? [result] : [];
    const ours = purchases.find(isOurs);
    if (!ours) return { status: 'submitted' };
    if (ours.purchaseState === 'pending') return { status: 'pending' };
    if (!isOurPaidPurchase(ours)) return { status: 'failed', error: 'Google Play did not confirm the purchase.' };
    purchaseRevision++;
    await acknowledge(ours);
    return { status: 'purchased' };
  } catch (err) {
    if (ErrorCode && err?.code === ErrorCode.UserCancelled) return { status: 'cancelled' };
    if (ErrorCode && err?.code === ErrorCode.AlreadyOwned) {
      const restored = await restorePurchases();
      if (restored.isPro) return { status: 'purchased' };
    }
    return { status: 'failed', error: err?.message || 'Purchase failed.' };
  }
}

export async function restorePurchases() {
  const revisionAtStart = purchaseRevision;
  try {
    await ensureConnection();
    const owned = (await lib().getAvailablePurchases()).filter(isOurPaidPurchase);
    await Promise.all(owned.map(acknowledge));
    return { isPro: owned.length > 0 || purchaseRevision !== revisionAtStart };
  } catch (err) {
    return { isPro: false, error: err?.message || 'Could not reach Google Play.' };
  }
}
