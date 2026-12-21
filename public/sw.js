// The part of the app that is awake when the app is closed: it shows a
// notification and opens the right page when it is pressed. Nothing else. It
// keeps no copy of any page or data (there is no fetch handler on purpose), so
// it can never show an old version of the app or leave records on a phone.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data.json(); } catch { /* shown without details below */ }
  // Something is always shown: a browser withdraws the permission of a site
  // that is woken and stays silent.
  event.waitUntil(Promise.all([
    self.registration.showNotification(message.title || 'PMS', {
      body: message.body || '',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: message.tag || 'notice',
      data: { url: message.url || '#/' }
    }),
    self.clients.matchAll({ type: 'window' }).then((pages) => pages.forEach((page) => page.postMessage({ type: 'notice-arrived' })))
  ]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Only ever a page of this app.
  const asked = event.notification.data && event.notification.data.url;
  const hash = typeof asked === 'string' && asked.startsWith('#/') ? asked : '#/';
  event.waitUntil((async () => {
    const [page] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!page) return self.clients.openWindow(`/${hash}`);
    await page.focus();
    return page.postMessage({ type: 'notice-open', hash });
  })());
});
