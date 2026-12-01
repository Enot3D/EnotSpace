// Retire the old app cache, including clients still controlled by the prior worker.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await caches.delete('printboss-v1');
    await self.registration.unregister();
  })());
});
