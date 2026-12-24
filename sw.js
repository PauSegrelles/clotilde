// Service worker mínimo: permite instalar la web como app (PWA) en el móvil.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('fetch', () => {});
