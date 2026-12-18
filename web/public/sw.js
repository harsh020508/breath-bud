// BreathBud offline shell + Stage 5 Web Push. Caches the app shell, the worklet,
// the WASM DSP, the YAMNet model and the MediaPipe audio runtime. It never
// touches audio: no audio data exists outside the AudioWorklet and the
// bioacoustics worker memory. The only binary that ever crosses this file is a
// 30 s waveform PNG attached to an urgent notification.
const VERSION = 'breathbud-v1-0-2';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/wasm/breathbud_wasm.wasm',
  '/worklet/breathbud-worklet.js',
  '/models/yamnet.tflite',
  '/mediapipe/audio_wasm_internal.js',
  '/mediapipe/audio_wasm_internal.wasm',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

/** Cache writes are optional: a quota error must never break the app. */
function safePut(cache, request, response) {
  try {
    return cache.put(request, response).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      // One missing optional asset (a model, an icon) must not fail the install.
      .then((cache) => Promise.allSettled(SHELL.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Network-first for documents, cache-first for the WASM and the hashed assets.
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(VERSION).then((c) => safePut(c, '/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html').then((r) => r || caches.match('/'))),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => safePut(c, request, copy));
        }
        return res;
      });
    }),
  );
});

// ---------------------------------------------------------------------------
// Stage 5: urgent push. Payload is scalar JSON plus an optional PNG data URL.
// ---------------------------------------------------------------------------

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = { title: 'BreathBud', body: event.data.text().slice(0, 200) };
  }
  const title = typeof payload.title === 'string' ? payload.title.slice(0, 120) : 'BreathBud caregiver alert';
  const body = typeof payload.body === 'string' ? payload.body.slice(0, 400) : 'Open the watch page for details.';
  const url = typeof payload.url === 'string' ? payload.url : '/';
  const tag = typeof payload.tag === 'string' ? payload.tag : 'breathbud-alert';

  const options = {
    body,
    tag,
    renotify: true,
    requireInteraction: true,
    vibrate: [300, 120, 300, 120, 300],
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url, ts: Date.now() },
  };

  if (typeof payload.image === 'string' && payload.image.startsWith('data:image/png;base64,')) {
    // Browsers that do not support `image` simply ignore it. Never truncate the
    // data URL: a sliced base64 string is not a valid image.
    if (payload.image.length <= 400 * 1024) options.image = payload.image;
  }

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        try {
          const url = new URL(client.url);
          if (url.origin === self.location.origin) {
            client.focus();
            if (typeof client.navigate === 'function') return client.navigate(target);
            return undefined;
          }
        } catch {
          // Ignore a client with an unparsable URL.
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
