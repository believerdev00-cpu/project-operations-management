// This browser and web push: turning it on, off, and keeping the server's
// record of it right.
//
// WHOSE BROWSER. Phones here are shared. The browser is registered to whoever
// pressed "Turn on" (OWNER_KEY holds their account id). Signing out takes it off
// the server at once; the same person signing in again gets it back without
// being asked; anybody else signing in does not inherit it.
//
// LATE ANSWERS. The browser asks its maker for an address, which can take a
// minute, and somebody may sign out meanwhile. `claim` is the latest piece of
// work registering this browser, and null once nobody should be: work that comes
// back to find it is no longer the claim must not leave a registration behind.

const SUBSCRIBE_TIMEOUT_MS = 45000;
const OWNER_KEY = 'ops-push-owner';
// Kept in memory too: in a browser with storage blocked a sign-out must still
// know that this browser is registered, and to whom.
let remembered = null;
const owner = {
  read: () => { try { return localStorage.getItem(OWNER_KEY) ?? remembered; } catch { return remembered; } },
  write: (id) => { remembered = String(id); try { localStorage.setItem(OWNER_KEY, remembered); } catch { /* in memory only */ } },
  clear: () => { remembered = null; try { localStorage.removeItem(OWNER_KEY); } catch { /* in memory only */ } }
};
let claim = null;

export const pushSupported = () => typeof window !== 'undefined'
  && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// An iPhone or iPad gives web push only to an app opened from the Home Screen.
export const needsHomeScreen = () => /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  ? !(window.matchMedia('(display-mode: standalone)').matches || navigator.standalone) : false;

const keyBytes = (key) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));

async function currentSubscription() {
  const registration = await navigator.serviceWorker.getRegistration('/');
  return registration ? registration.pushManager.getSubscription() : null;
}

// One question to the browser at a time. A second press while the first is still
// unanswered waits for the same answer instead of asking again beside it.
let asking = null;
function subscribe(key) {
  if (asking?.key !== key) {
    const mine = { key };
    mine.answer = askBrowser(key).finally(() => { if (asking === mine) asking = null; });
    asking = mine;
  }
  return asking.answer;
}

async function askBrowser(key) {
  await navigator.serviceWorker.register('/sw.js');
  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  // A subscription made with an older server key is useless to the new one.
  if (existing) {
    const made = existing.options?.applicationServerKey;
    const wanted = keyBytes(key);
    if (!made || (made.byteLength === wanted.length && new Uint8Array(made).every((byte, index) => byte === wanted[index]))) return existing;
    await existing.unsubscribe();
  }
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
}

// The promise's answer, or `instead` when it takes too long.
async function within(ms, promise, instead) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(instead), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

const register = (fetchJson, subscription) => fetchJson('/api/notifications/devices', {
  method: 'POST', body: JSON.stringify({ subscription: subscription.toJSON() })
});
const unregister = (fetchJson, subscription) => fetchJson('/api/notifications/devices', {
  method: 'DELETE', body: JSON.stringify({ endpoint: subscription.endpoint })
});

// Both at once, so that neither a dead connection nor a slow one keeps the other
// waiting. Ending the browser's own side is what counts: its address stops
// working, and the server drops it at the next send.
async function drop(fetchJson, subscription) {
  const [ended] = await Promise.allSettled([subscription.unsubscribe(), unregister(fetchJson, subscription)]);
  if (ended.status === 'rejected') throw ended.reason;
}

// Registers this browser for the person, unless they signed out (or turned it
// off) before it was finished. Answers whether it stands.
async function claimFor(fetchJson, subscription, mine) {
  if (claim === mine) await register(fetchJson, subscription);
  if (claim === mine) return true;
  // Somebody newer may be registering this same browser: then it is theirs.
  if (claim === null) await drop(fetchJson, subscription);
  return false;
}

// 'unsupported' | 'home-screen' | 'blocked' | 'on' | 'off'
export async function deviceState(userId) {
  if (needsHomeScreen()) return 'home-screen';
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const subscription = await currentSubscription();
  return subscription && owner.read() === String(userId) ? 'on' : 'off';
}

// Must be called from a press: browsers ignore the question otherwise. Answers
// the new state, or 'slow' / 'failed' when the browser gave no address (its own
// reason is English and goes to the console).
export async function turnOn(fetchJson, userId, key) {
  if (await Notification.requestPermission() !== 'granted') return Notification.permission === 'denied' ? 'blocked' : 'off';
  // Opening the app may still be removing what the last person left here.
  await within(5000, syncing.catch(() => {}));
  const mine = { userId };
  claim = mine;
  let subscription;
  try {
    subscription = await within(SUBSCRIBE_TIMEOUT_MS, subscribe(key), null);
  } catch (error) {
    console.warn('The browser could not turn notifications on:', error);
    return 'failed';
  }
  if (!subscription) return 'slow';
  // Written before the server is told: if the answer is lost on the way back, a
  // sign-out must still know whose registration there may be.
  if (claim === mine) owner.write(userId);
  try {
    return await claimFor(fetchJson, subscription, mine) ? 'on' : 'off';
  } catch (error) {
    if (claim === mine) {
      claim = null;
      owner.clear();
      await drop(fetchJson, subscription).catch(() => {});
    }
    throw error;
  }
}

export async function turnOff(fetchJson) {
  claim = null;
  const subscription = await currentSubscription();
  if (subscription) await drop(fetchJson, subscription);
  owner.clear();
}

export async function testThisDevice(fetchJson) {
  const subscription = await currentSubscription();
  return fetchJson('/api/notifications/devices/test', { method: 'POST', body: JSON.stringify({ endpoint: subscription?.endpoint || '' }) });
}

// Every time the app opens: the owner's browser is registered again (its
// address can change, and a new password clears the list); anybody else's
// sign-in removes the one left behind. Quiet, because nobody asked for it.
let syncing = Promise.resolve();
export function syncDevice(fetchJson, userId) {
  syncing = syncNow(fetchJson, userId);
  return syncing;
}

async function syncNow(fetchJson, userId) {
  if (!pushSupported()) return;
  if (owner.read() !== String(userId)) {
    const left = await currentSubscription();
    if (left) await left.unsubscribe();
    return;
  }
  if (Notification.permission !== 'granted') return;
  const mine = { userId };
  claim = mine;
  const { push } = await fetchJson('/api/notifications/settings');
  // Not when they turned it off everywhere: opening the app on the other phone
  // must not bring it back.
  if (push?.key && push.on && claim === mine) await claimFor(fetchJson, await subscribe(push.key), mine);
}

// A session that ended by itself -- twelve hours passed, the account was
// suspended, its password was changed -- or the app opened with nobody signed
// in. There is no working session to tell the server with, so the browser ends
// its own side, which is enough: its address stops working, and the server drops
// it at the next send. The same person signing in gets it back without a press.
export async function forgetOnExpiry(userId = null) {
  claim = null;
  // A newer sign-in in another tab: this browser is in use, and that sign-in has
  // already settled whose it is.
  try { if (localStorage.getItem('ops-token')) return; } catch { /* nobody is remembered */ }
  const whose = owner.read();
  if (!pushSupported() || (userId !== null && whose !== null && whose !== String(userId))) return;
  const subscription = await currentSubscription();
  if (subscription) await subscription.unsubscribe();
}

// Signing out. Uses its own request with the session that is about to be
// forgotten, and outlives the page. It waits for nothing: whatever is still on
// its way finds `claim` gone and undoes itself. The owner is remembered (above).
export async function forgetOnSignOut(token, userId) {
  claim = null;
  // Two accounts can be open in two tabs: another account's browser is left alone.
  const whose = owner.read();
  if (!pushSupported() || (whose !== null && whose !== String(userId))) return;
  const subscription = await currentSubscription();
  if (!subscription) return;
  await drop((url, options) => fetch(url, {
    ...options, keepalive: true, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  }), subscription);
}
