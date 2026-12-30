const CACHE_PREFIX = "drogalink-tarefas-offline-";
const CACHE_NAME = CACHE_PREFIX + "v2";
const OFFLINE_PAGE = "/offline.html";

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.add(new Request(OFFLINE_PAGE, { cache: "reload", redirect: "error" }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || request.mode !== "navigate") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || (url.pathname !== "/" && url.pathname !== "/index.html")) return;

  // API, login, logout e páginas autenticadas nunca são gravados no Cache Storage.
  event.respondWith(fetch(request, { cache: "no-store" }).catch(async () => {
    const page = await (await caches.open(CACHE_NAME)).match(OFFLINE_PAGE);
    return page ?? new Response("Sem conexão. Tente novamente quando estiver online.", {
      status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }));
});

// Notificações do Chat geral. Várias mensagens seguidas viram uma só notificação com a contagem.
const CHAT_TAG = "chat-geral";
self.addEventListener("push", event => {
  let message = {};
  try { message = event.data?.json() ?? {}; } catch {}
  event.waitUntil((async () => {
    const open = await self.registration.getNotifications({ tag: CHAT_TAG });
    const count = (open[0]?.data?.count ?? 0) + 1;
    for (const notification of open) notification.close();
    const author = message.author || "Nova mensagem";
    await self.registration.showNotification(count > 1 ? `Chat geral · ${count} mensagens novas` : `Chat geral · ${author}`, {
      body: count > 1 ? `Última de ${author}${message.body ? ": " + message.body : ""}` : message.body || "",
      tag: CHAT_TAG, renotify: true, icon: "/icons/drogalink-192.png", badge: "/icons/drogalink-192.png",
      data: { count, url: message.url || "/?pagina=chat" }
    });
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/?pagina=chat", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find(row => new URL(row.url).origin === self.location.origin);
    if (client) {
      client.postMessage({ type: "abrir-chat" });
      return client.focus();
    }
    return self.clients.openWindow(url);
  })());
});
