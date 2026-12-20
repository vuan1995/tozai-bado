// API lịch chơi cầu lông công khai + đăng ký tự bấm (có giới hạn số lượng tối đa).
// Lưu bằng Netlify Blobs (store "tozai-bado-events"): mỗi buổi chơi là 1 khoá "ev_<id>".
//
// CÔNG KHAI (không cần PIN):
//   GET  /api/events                         -> các buổi sắp tới + danh sách tên đã đăng ký
//   POST /api/events {action:"register", eventId, name, token}   -> đăng ký (tự chặn khi đủ người)
//   POST /api/events {action:"cancel",   eventId, token, name?}  -> huỷ đăng ký của chính thiết bị đó
// ADMIN (header x-admin-pin = ADMIN_PIN):
//   GET  /api/events?admin=1                 -> tất cả buổi (kể cả đã qua)
//   POST /api/events {action:"upsert", event}   |  {action:"delete", id}
//                    {action:"adminAdd", eventId, name} | {action:"adminRemove", eventId, name}
import { getStore } from "@netlify/blobs";
import { timingSafeEqual, randomUUID } from "node:crypto";

const MAX_BODY = 64 * 1024;
const MAX_NAME = 40;
const MAX_PER_TOKEN = 4; // 1 thiết bị được đăng ký tối đa 4 tên (bản thân + bạn bè)

const reply = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

function isAdmin(req) {
  const expected = process.env.ADMIN_PIN || "";
  if (!expected) return false;
  const given = req.headers.get("x-admin-pin") || "";
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Ngày hôm nay theo giờ Nhật (YYYY-MM-DD)
export function todayJst(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

const normName = (s) =>
  String(s || "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

const cleanText = (s, max) => String(s == null ? "" : s).replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

function sanitizeEvent(raw, existing) {
  const e = raw || {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(e.date || "") ? e.date : null;
  if (!date) return { error: "Ngày không hợp lệ" };
  const time = (t) => (/^\d{2}:\d{2}$/.test(t || "") ? t : "");
  const num = (v, lo, hi, d) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    event: {
      id: existing ? existing.id : (/^[a-z0-9]{6,30}$/.test(e.id || "") ? e.id : randomUUID().replace(/-/g, "").slice(0, 12)),
      date,
      start: time(e.start),
      end: time(e.end),
      place: cleanText(e.place, 120),
      courts: num(e.courts, 0, 50, 0),
      fee: num(e.fee, 0, 1000000, 0),
      max: num(e.max, 0, 500, 0), // 0 = không giới hạn
      shoes: e.shoes !== false,
      note: cleanText(e.note, 300),
      closed: !!e.closed,
      regs: existing ? existing.regs : [],
    },
  };
}

function publicView(ev, today) {
  const regs = ev.regs || [];
  return {
    id: ev.id, date: ev.date, start: ev.start, end: ev.end, place: ev.place,
    courts: ev.courts, fee: ev.fee, max: ev.max, shoes: ev.shoes, note: ev.note,
    closed: !!ev.closed || ev.date < today,
    count: regs.length,
    full: ev.max > 0 && regs.length >= ev.max,
    names: regs.map((r) => ({ name: r.name, at: r.at })),
  };
}

// Đọc-sửa-ghi an toàn khi nhiều người bấm cùng lúc (etag + thử lại)
async function mutate(store, key, fn) {
  for (let i = 0; i < 8; i++) {
    const cur = await store.getWithMetadata(key, { type: "json" });
    if (!cur || !cur.data) return { status: 404, body: { ok: false, error: "not_found", message: "Không tìm thấy buổi chơi" } };
    const out = fn(cur.data);
    if (out.error) return { status: out.status || 400, body: { ok: false, error: out.error, message: out.message, event: out.event } };
    const res = await store.setJSON(key, out.data, { onlyIfMatch: cur.etag });
    if (res.modified) return { status: 200, body: { ok: true, data: out.data, extra: out.extra } };
  }
  return { status: 503, body: { ok: false, error: "busy", message: "Đang có nhiều người đăng ký, thử lại sau vài giây" } };
}

async function listEvents(store) {
  const { blobs } = await store.list({ prefix: "ev_" });
  const docs = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  return docs.filter(Boolean);
}

export async function handle(req, store, now = new Date()) {
  const url = new URL(req.url);
  const today = todayJst(now);
  const admin = isAdmin(req);

  if (req.method === "GET") {
    const wantAdmin = url.searchParams.get("admin") === "1";
    if (wantAdmin && !admin) return reply({ ok: false, error: "bad_pin", message: "Sai mã PIN" }, 401);
    const docs = await listEvents(store);
    docs.sort((a, b) => (a.date + (a.start || "")).localeCompare(b.date + (b.start || "")));
    if (wantAdmin) {
      return reply({ ok: true, today, events: docs.map((d) => ({ ...d, past: d.date < today })) });
    }
    const upcoming = docs.filter((d) => d.date >= today).map((d) => publicView(d, today));
    return reply({ ok: true, today, events: upcoming });
  }

  if (req.method !== "POST") return reply({ ok: false, error: "method_not_allowed" }, 405);

  const text = await req.text();
  if (text.length > MAX_BODY) return reply({ ok: false, error: "too_large" }, 413);
  let body;
  try { body = JSON.parse(text); } catch (e) { return reply({ ok: false, error: "bad_json" }, 400); }
  const action = body && body.action;

  // ---------- Công khai ----------
  if (action === "register") {
    if (body.website) return reply({ ok: true }); // ô ẩn chống bot: bot điền thì bỏ qua âm thầm
    const name = cleanText(body.name, MAX_NAME);
    const token = cleanText(body.token, 64);
    if (!name) return reply({ ok: false, error: "bad_name", message: "Hãy nhập tên" }, 400);
    if (!token) return reply({ ok: false, error: "bad_token" }, 400);
    const r = await mutate(store, "ev_" + cleanText(body.eventId, 40), (ev) => {
      if (ev.closed || ev.date < today) return { error: "closed", status: 409, message: "Buổi chơi đã đóng đăng ký" };
      const regs = ev.regs || [];
      if (regs.some((x) => normName(x.name) === normName(name))) return { error: "duplicate", status: 409, message: "Tên này đã đăng ký rồi" };
      if (regs.filter((x) => x.token === token).length >= MAX_PER_TOKEN) return { error: "too_many", status: 429, message: "Một thiết bị chỉ đăng ký tối đa " + MAX_PER_TOKEN + " tên" };
      if (ev.max > 0 && regs.length >= ev.max) return { error: "full", status: 409, message: "Buổi này đã đủ " + ev.max + " người" };
      regs.push({ name, token, at: new Date().toISOString() });
      return { data: { ...ev, regs } };
    });
    if (r.status !== 200) return reply(r.body, r.status);
    return reply({ ok: true, event: publicView(r.body.data, today) });
  }

  if (action === "cancel") {
    const token = cleanText(body.token, 64);
    const name = body.name ? normName(cleanText(body.name, MAX_NAME)) : null;
    if (!token) return reply({ ok: false, error: "bad_token" }, 400);
    const r = await mutate(store, "ev_" + cleanText(body.eventId, 40), (ev) => {
      const before = (ev.regs || []).length;
      const regs = (ev.regs || []).filter((x) => !(x.token === token && (!name || normName(x.name) === name)));
      if (regs.length === before) return { error: "not_yours", status: 403, message: "Chỉ huỷ được tên đăng ký từ thiết bị này" };
      return { data: { ...ev, regs } };
    });
    if (r.status !== 200) return reply(r.body, r.status);
    return reply({ ok: true, event: publicView(r.body.data, today) });
  }

  // ---------- Admin ----------
  if (!admin) {
    if (!process.env.ADMIN_PIN) return reply({ ok: false, error: "no_pin_configured", message: "Chưa đặt biến môi trường ADMIN_PIN trên Netlify" }, 503);
    return reply({ ok: false, error: "bad_pin", message: "Sai mã PIN" }, 401);
  }

  if (action === "upsert") {
    const id = body.event && body.event.id ? "ev_" + cleanText(body.event.id, 40) : null;
    if (id) {
      const r = await mutate(store, id, (ev) => {
        const s = sanitizeEvent(body.event, ev);
        if (s.error) return { error: "bad_event", message: s.error };
        return { data: s.event };
      });
      if (r.status === 200) return reply({ ok: true, event: r.body.data });
      if (r.status !== 404) return reply(r.body, r.status);
    }
    const s = sanitizeEvent(body.event, null);
    if (s.error) return reply({ ok: false, error: "bad_event", message: s.error }, 400);
    await store.setJSON("ev_" + s.event.id, s.event);
    return reply({ ok: true, event: s.event });
  }

  if (action === "delete") {
    await store.delete("ev_" + cleanText(body.id, 40));
    return reply({ ok: true });
  }

  if (action === "adminAdd") {
    const name = cleanText(body.name, MAX_NAME);
    if (!name) return reply({ ok: false, error: "bad_name" }, 400);
    const r = await mutate(store, "ev_" + cleanText(body.eventId, 40), (ev) => {
      const regs = ev.regs || [];
      if (regs.some((x) => normName(x.name) === normName(name))) return { error: "duplicate", status: 409, message: "Tên này đã có" };
      regs.push({ name, token: "admin", at: new Date().toISOString() }); // admin được phép vượt mức tối đa
      return { data: { ...ev, regs } };
    });
    return r.status === 200 ? reply({ ok: true, event: r.body.data }) : reply(r.body, r.status);
  }

  if (action === "adminRemove") {
    const name = normName(cleanText(body.name, MAX_NAME));
    const r = await mutate(store, "ev_" + cleanText(body.eventId, 40), (ev) => ({
      data: { ...ev, regs: (ev.regs || []).filter((x) => normName(x.name) !== name) },
    }));
    return r.status === 200 ? reply({ ok: true, event: r.body.data }) : reply(r.body, r.status);
  }

  return reply({ ok: false, error: "bad_action" }, 400);
}

export default async (req) => handle(req, getStore({ name: "tozai-bado-events", consistency: "strong" }));

export const config = { path: "/api/events" };
