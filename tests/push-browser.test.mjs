// The browser's half of web push (src/push.js), with a browser made of plain
// objects: no server, no database, no network.
//
// Phones here are shared. What is proved is that a press asks the browser once,
// that waiting ends, and that after a sign-out this browser receives nothing --
// also when the sign-out comes while something is still on its way.

let passed = 0;
let failed = 0;
const check = (label, ok, detail) => {
  if (ok) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` -- ${JSON.stringify(detail)}`}`); }
};
const section = (title) => console.log(`\n=== ${title} ===`);

// 45 seconds pass in 45 milliseconds here; what was asked for is written down.
const realTimeout = globalThis.setTimeout;
const waits = [];
globalThis.setTimeout = (run, ms, ...rest) => { waits.push(ms); return realTimeout(run, ms / 1000, ...rest); };
const pause = (ms = 5) => new Promise((resolve) => realTimeout(resolve, ms));
const later = () => { const it = {}; it.promise = new Promise((resolve, reject) => { it.resolve = resolve; it.reject = reject; }); return it; };

const KEY = 'AQID';
let world;
function fresh({ storage = 'works', permission = 'granted' } = {}) {
  world = { asked: 0, made: 0, live: null, server: new Map(), subscribeWith: null, fetchFails: false, permission, store: new Map() };
  const make = (key) => {
    const item = { endpoint: `https://push.test/${(world.made += 1)}`, options: { applicationServerKey: new Uint8Array(key).buffer },
      toJSON: () => ({ endpoint: item.endpoint }), unsubscribe: async () => { if (world.live === item) world.live = null; return true; } };
    world.live = item;
    return item;
  };
  const registration = { pushManager: {
    getSubscription: async () => world.live,
    subscribe: async ({ applicationServerKey }) => {
      world.asked += 1;
      if (world.subscribeWith) await world.subscribeWith.promise;
      return make(applicationServerKey);
    }
  } };
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define('window', { PushManager: 1, Notification: 1, matchMedia: () => ({ matches: false }) });
  define('navigator', { userAgent: 'test', platform: 'test', serviceWorker: { register: async () => registration, ready: Promise.resolve(registration), getRegistration: async () => registration } });
  define('Notification', { get permission() { return world.permission; }, requestPermission: async () => world.permission });
  define('localStorage', storage === 'works'
    ? { getItem: (key) => world.store.get(key) ?? null, setItem: (key, value) => world.store.set(key, value), removeItem: (key) => world.store.delete(key) }
    : new Proxy({}, { get() { throw new Error('storage is blocked'); } }));
  define('fetch', async (url, options) => { if (world.fetchFails) throw new TypeError('Failed to fetch'); await serve(null, url, options); return { ok: true }; });
}
// The server's side: which account each browser address is registered to.
async function serve(userId, url, { method = 'GET', body } = {}) {
  const sent = body ? JSON.parse(body) : {};
  if (url.endsWith('/devices') && method === 'POST') {
    if (world.postWith) await world.postWith.promise;
    world.server.set(sent.subscription.endpoint, userId);
    if (world.loseAnswer) throw new Error('offline');
  }
  if (url.endsWith('/devices') && method === 'DELETE') world.server.delete(sent.endpoint);
  return { push: { key: KEY, on: world.pushOn !== false } };
}
const as = (userId) => (url, options) => (world.fetchFails ? Promise.reject(new Error('offline')) : serve(userId, url, options));
// Would this browser still show somebody a notification meant for that account?
const receives = (userId) => Boolean(world.live && world.server.get(world.live.endpoint) === userId);

const push = await import('../src/push.js');
const { deviceState, forgetOnExpiry, forgetOnSignOut, syncDevice, turnOff, turnOn } = push;

try {
  section('1. turning it on');
  fresh();
  check('a press turns it on', await turnOn(as(1), 1, KEY) === 'on' && receives(1) && await deviceState(1) === 'on');
  check('  asking the browser once', world.asked === 1, world.asked);
  check('  with a limit of 45 seconds', waits.includes(45000));
  await syncDevice(as(1), 1);
  check('  and opening the app again asks for nothing new', world.asked === 1 && receives(1), world.asked);

  fresh();
  world.subscribeWith = later();
  check('a browser that does not answer ends as "slow"', await turnOn(as(1), 1, KEY) === 'slow');
  const again = turnOn(as(1), 1, KEY);
  await pause();
  check('  a second press joins the same question', world.asked === 1, world.asked);
  world.subscribeWith.resolve();
  check('  and succeeds when the answer comes', await again === 'on' && receives(1) && world.made === 1, world);

  fresh();
  world.subscribeWith = later();
  const refused = turnOn(as(1), 1, KEY).catch((error) => error.message);
  world.subscribeWith.reject(new Error('Registration failed - push service error'));
  check('a browser that refuses is a state, not the browser’s own English', await refused === 'failed', await refused);
  fresh({ permission: 'denied' });
  check('a "no" is "blocked", and nothing is asked', await turnOn(as(1), 1, KEY) === 'blocked' && world.asked === 0);

  section('2. whose browser it is');
  fresh();
  world.fetchFails = true;
  const error = await turnOn(as(1), 1, KEY).then(() => null, (caught) => caught);
  check('when the server cannot be told, it is an error and not "on"', Boolean(error) && await deviceState(1) === 'off');
  check('  and no half-made registration is left', world.live === null);
  fresh();
  world.loseAnswer = true;
  await turnOn(as(1), 1, KEY).catch(() => {});
  check('when only the answer is lost, the browser receives nothing either', !receives(1), [...world.server]);

  fresh();
  await turnOn(as(1), 1, KEY);
  await syncDevice(as(2), 2);
  check('somebody else signing in does not inherit it', !receives(1) && !receives(2) && await deviceState(2) === 'off');
  await syncDevice(as(1), 1);
  check('  and its owner gets it back', receives(1));
  world.pushOn = false;
  await world.live.unsubscribe();
  await syncDevice(as(1), 1);
  check('turned off everywhere: opening the app does not bring it back', !receives(1));

  section('3. signing out');
  fresh();
  await turnOn(as(1), 1, KEY);
  await forgetOnSignOut('token', 1);
  check('nothing is received after it, and the server forgot the device', world.live === null && world.server.size === 0);
  fresh();
  await turnOn(as(1), 1, KEY);
  world.fetchFails = true;
  await forgetOnSignOut('token', 1);
  check('also with no connection', world.live === null);
  fresh({ storage: 'blocked' });
  await turnOn(as(1), 1, KEY);
  await forgetOnSignOut('token', 1);
  check('also in a browser that remembers nothing', world.live === null && world.server.size === 0);
  fresh();
  await turnOn(as(1), 1, KEY);
  await forgetOnSignOut('token', 2);
  check('another account signing out in another tab leaves it alone', receives(1));

  fresh();
  world.subscribeWith = later();
  let pending = turnOn(as(1), 1, KEY).catch(() => {});
  await pause();
  await Promise.race([forgetOnSignOut('token', 1), pause(20)]);
  world.subscribeWith.resolve();
  await pending;
  await pause();
  check('signed out while the browser was still answering: not registered afterwards', !receives(1) && world.live === null, [...world.server]);
  fresh();
  world.postWith = later();
  pending = turnOn(as(1), 1, KEY).catch(() => {});
  await pause();
  await Promise.race([forgetOnSignOut('token', 1), pause(20)]);
  world.postWith.resolve();
  await pending;
  await pause();
  check('signed out while the server was being told: the same', !receives(1), [...world.server]);
  fresh();
  world.store.set('ops-push-owner', '1');
  world.subscribeWith = later();
  pending = syncDevice(as(1), 1).catch(() => {});
  await pause();
  const out = forgetOnSignOut('token', 1).then(() => 'done');
  check('opening the app and signing out at once does not wait for the browser', await Promise.race([out, pause(20)]) === 'done');
  world.subscribeWith.resolve();
  await pending;
  await pause();
  check('  and the late answer registers nobody', !receives(1) && world.live === null, [...world.server]);

  section('3b. a session that ended by itself');
  fresh();
  await turnOn(as(1), 1, KEY);
  await forgetOnExpiry(1);
  check('this browser receives nothing after it', world.live === null);
  await syncDevice(as(2), 2);
  check('  nor for the next person to sign in', world.live === null);
  await syncDevice(as(1), 1);
  check('  and its owner signing in again gets it back, with no press', receives(1));
  world.store.set('ops-token', 'a newer sign-in');
  await forgetOnExpiry(1);
  check('an old tab ending does not silence a newer sign-in', receives(1));
  world.store.delete('ops-token');
  await forgetOnExpiry(2);
  check('another account’s session ending leaves it alone', receives(1));
  await forgetOnExpiry();
  check('the app opened with nobody signed in: nothing is received', world.live === null);
  fresh();
  world.subscribeWith = later();
  pending = turnOn(as(1), 1, KEY).catch(() => {});
  await pause();
  await forgetOnExpiry(1);
  world.subscribeWith.resolve();
  await pending;
  await pause();
  check('ended while the browser was still answering: not registered afterwards', !receives(1) && world.live === null);

  section('4. turning it off');
  fresh();
  await turnOn(as(1), 1, KEY);
  await turnOff(as(1));
  check('off is off', world.live === null && world.server.size === 0 && await deviceState(1) === 'off');
  fresh();
  await turnOn(as(1), 1, KEY);
  world.fetchFails = true;
  await turnOff(as(1)).catch(() => {});
  check('also with no connection', world.live === null);
} catch (caught) {
  failed += 1;
  console.error('  FAIL  the suite stopped:', caught);
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
