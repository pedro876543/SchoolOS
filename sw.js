/* SchoolOS: recebe as notificações quando o site está fechado. Não guarda páginas. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let m = {}; try { m = e.data.json(); } catch { /* mensagem vazia */ }
  e.waitUntil(self.registration.showNotification(m.t || 'SchoolOS', { body: m.b || 'Tem novidade da turma.', icon: '/icon-192.png', tag: m.id || 'schoolos', data: { id: m.id || '' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const id = e.notification.data?.id || '';
  e.waitUntil((async () => {
    const c = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))[0];
    if (c) { c.postMessage({ ver: id }); return c.focus(); }
    return self.clients.openWindow(id ? '/#ver-' + id : '/');
  })());
});
