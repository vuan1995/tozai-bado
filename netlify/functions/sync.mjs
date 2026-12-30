// API đồng bộ dữ liệu Tozai Bado giữa nhiều admin.
// Lưu bằng Netlify Blobs (có sẵn trong Netlify, không cần tài khoản/dịch vụ khác).
//
//   GET  /api/sync?r=players:3,live:12   -> chỉ trả về các phần (section) đã đổi so với bản client đang có
//   PUT  /api/sync  {section, baseRev, value} -> ghi 1 phần; nếu baseRev không khớp bản trên server
//                                              (có admin khác vừa sửa) trả 409 kèm bản mới nhất.
//
// Mọi request phải có header  x-admin-pin  khớp biến môi trường ADMIN_PIN (đặt trong
// Netlify > Site configuration > Environment variables).
import { getStore } from "@netlify/blobs";
import { timingSafeEqual } from "node:crypto";

const SECTIONS = ["players", "sessions", "tubes", "qr", "settings", "live"];
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const reply = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

function pinStatus(req) {
  const expected = process.env.ADMIN_PIN || "";
  if (!expected) return "no_pin_configured";
  const given = req.headers.get("x-admin-pin") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return "bad_pin";
  return timingSafeEqual(a, b) ? "ok" : "bad_pin";
}

function parseKnownRevs(url) {
  const known = {};
  const raw = url.searchParams.get("r") || "";
  raw.split(",").forEach((pair) => {
    const [name, rev] = pair.split(":");
    if (SECTIONS.includes(name) && /^\d+$/.test(rev || "")) known[name] = parseInt(rev, 10);
  });
  return known;
}

export default async (req) => {
  const status = pinStatus(req);
  if (status === "no_pin_configured") {
    return reply({ ok: false, error: "no_pin_configured", message: "Chưa đặt biến môi trường ADMIN_PIN trên Netlify" }, 503);
  }
  if (status !== "ok") return reply({ ok: false, error: "bad_pin", message: "Sai mã PIN" }, 401);

  const store = getStore({ name: "tozai-bado", consistency: "strong" });
  const url = new URL(req.url);

  // Mỗi lúc chỉ 1 máy (1 tab) được đọc/ghi. POST {action:"claim"} = đăng nhập ở máy này, máy trước nhận 423 và tự đăng xuất.
  // Muốn nhiều admin cùng dùng như trước: đặt biến môi trường ALLOW_MULTI_ADMIN = 1 trên Netlify.
  const device = (req.headers.get("x-device") || "").slice(0, 60);
  const tab = (req.headers.get("x-tab") || "").slice(0, 60);
  // Bản app cũ không gửi mã máy → từ chối, để tab cũ không ghi đè dữ liệu mới.
  if (!device) return reply({ ok: false, error: "old_version", message: "Bản app cũ, hãy tải lại trang" }, 401);
  if (req.method === "POST") {
    let b = {};
    try { b = JSON.parse(await req.text()); } catch (e) { /* bỏ qua */ }
    if (!b || b.action !== "claim") return reply({ ok: false, error: "bad_action" }, 400);
    await store.setJSON("session", { device, tab, label: String(b.label || "").slice(0, 40), at: new Date().toISOString() });
    return reply({ ok: true });
  }
  if (process.env.ALLOW_MULTI_ADMIN !== "1") {
    const cur = await store.get("session", { type: "json" });
    if (!cur || cur.device !== device || cur.tab !== tab) {
      return reply({ ok: false, error: "other_device", current: cur ? { device: cur.device, label: cur.label, at: cur.at } : null }, 423);
    }
  }

  if (req.method === "GET") {
    const known = parseKnownRevs(url);
    const entries = await Promise.all(
      SECTIONS.map(async (name) => [name, await store.get("sec_" + name, { type: "json" })])
    );
    const sections = {};
    for (const [name, doc] of entries) {
      const rev = doc && doc.rev ? doc.rev : 0;
      if (known[name] === rev) continue; // client đã có bản này
      sections[name] = { rev, value: doc ? doc.value : null };
    }
    return reply({ ok: true, sections });
  }

  if (req.method === "PUT") {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) return reply({ ok: false, error: "too_large", message: "Dữ liệu quá lớn" }, 413);
    let body;
    try { body = JSON.parse(text); } catch (e) { return reply({ ok: false, error: "bad_json" }, 400); }
    const { section, baseRev, value } = body || {};
    if (!SECTIONS.includes(section)) return reply({ ok: false, error: "bad_section" }, 400);
    if (!Number.isInteger(baseRev) || baseRev < 0) return reply({ ok: false, error: "bad_base_rev" }, 400);

    const key = "sec_" + section;
    const cur = await store.getWithMetadata(key, { type: "json" });
    const curRev = cur && cur.data && cur.data.rev ? cur.data.rev : 0;
    if (curRev !== baseRev) {
      return reply({ ok: false, error: "conflict", current: { rev: curRev, value: cur ? cur.data.value : null } }, 409);
    }
    const next = { rev: curRev + 1, value, updatedAt: new Date().toISOString() };
    const res = cur
      ? await store.setJSON(key, next, { onlyIfMatch: cur.etag })
      : await store.setJSON(key, next, { onlyIfNew: true });
    if (!res.modified) {
      // có admin khác ghi chen vào giữa chừng
      const again = await store.get(key, { type: "json" });
      return reply({ ok: false, error: "conflict", current: { rev: again ? again.rev : 0, value: again ? again.value : null } }, 409);
    }
    return reply({ ok: true, rev: next.rev });
  }

  return reply({ ok: false, error: "method_not_allowed" }, 405);
};

export const config = { path: "/api/sync" };
