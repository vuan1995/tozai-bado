// Chỉ để hiện trang báo mất mạng. KHÔNG lưu sẵn app, để mở lên luôn là bản mới nhất.
const OFFLINE = '<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tozai Bado</title><body style="margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;font-family:system-ui,sans-serif;background:#FFF6F8;color:#8A2F52;padding:24px"><h1 style="font-size:22px">Đang mất mạng</h1><p>Kiểm tra Wi-Fi hoặc 4G rồi thử lại nhé.</p><button onclick="location.reload()" style="font:700 16px system-ui;padding:14px 22px;border:0;border-radius:14px;background:#F4ADC4;color:#4A1029">Thử lại</button>';
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.mode !== "navigate") return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { "content-type": "text/html; charset=utf-8" } })));
});
