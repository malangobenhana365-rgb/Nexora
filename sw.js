"use strict";
// Service worker NEXORA Q — affichage des notifications de suivi sur mobile (Android exige showNotification()).
// Il ne gère PAS de notifications « push » reçues navigateur fermé : voir README, section « Notifications ».
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) { if ("focus" in client) return client.focus(); }
    return self.clients.openWindow("/");
  })());
});
