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
import * as XLSX from "xlsx";

// Link file Google Sheet "Lịch sân TozaiBado" (admin đổi được ở tab Lịch). Sheet là nơi quản lý lịch sân chính.
const DEFAULT_SHEET_URL = "https://docs.google.com/spreadsheets/d/1vRHScJqwuAJnx0-fxQwsXRXTXa8g2gcY/edit";
const SYNC_EVERY_MS = 15 * 60 * 1000; // tự cập nhật từ Sheet nếu bản cũ hơn 15 phút (khi có người mở trang /lich)
const SKIP_NOTE = /^s[aâ]n\s*t[aậ]p$/i; // dòng có Chú Thích = "Sân Tập" thì bỏ qua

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
  const fromSheet = !!(existing && existing.src === "sheet");
  const date = fromSheet ? existing.date : (/^\d{4}-\d{2}-\d{2}$/.test(e.date || "") ? e.date : null);
  if (!date) return { error: "Ngày không hợp lệ" };
  const time = (t) => (/^\d{2}:\d{2}$/.test(t || "") ? t : "");
  const num = (v, lo, hi, d) => {
    if (v === "" || v == null) return d;
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    event: {
      ...(existing || {}),
      id: existing ? existing.id : (/^[a-z0-9]{6,30}$/.test(e.id || "") ? e.id : randomUUID().replace(/-/g, "").slice(0, 12)),
      date,
      start: fromSheet ? existing.start : time(e.start),
      end: fromSheet ? existing.end : time(e.end),
      place: fromSheet ? existing.place : cleanText(e.place, 120),
      courts: num(e.courts, 0, 50, null), // null = chưa rõ (không hiện)
      fee: num(e.fee, 0, 1000000, null),  // null = chưa rõ; 0 = miễn phí
      max: num(e.max, 0, 500, 0),         // 0 = không giới hạn
      shoes: e.shoes !== false,
      note: cleanText(e.note, 300),
      closed: !!e.closed,
      hidden: !!e.hidden,
      regs: existing ? existing.regs : [],
    },
  };
}

// Hạn tự huỷ: trước giờ bắt đầu buổi chơi CANCEL_BEFORE_H giờ (giờ Nhật). Quá hạn → phải liên hệ Admin.
const CANCEL_BEFORE_H = 24;
const ADMIN_NAMES = ["An", "Dũng", "Lợi", "Sang", "Hạ"];
export function cancelDeadline(ev) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ev.date || "");
  if (!m) return null;
  const t = /^(\d{1,2}):(\d{2})$/.exec(ev.start || "");
  const startUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], t ? +t[1] : 0, t ? +t[2] : 0) - 9 * 3600 * 1000;
  return new Date(startUtc - CANCEL_BEFORE_H * 3600 * 1000);
}
function publicView(ev, today, now = new Date()) {
  const dl = cancelDeadline(ev);
  const regs = ev.regs || [];
  return {
    id: ev.id, date: ev.date, start: ev.start, end: ev.end, place: ev.place,
    courts: ev.courts == null ? null : ev.courts, fee: ev.fee == null ? null : ev.fee, max: ev.max, shoes: ev.shoes, note: ev.note,
    mapUrl: ev.mapUrl || "", booker: ev.booker || "", sheetNote: ev.sheetNote || "",
    closed: !!ev.closed || ev.date < today,
    count: regs.length,
    cancelBy: dl ? dl.toISOString() : null,
    canCancel: dl ? now.getTime() <= dl.getTime() : true,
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

// ---------- Đọc Google Sheet ----------
const stripVi = (t) => String(t == null ? "" : t).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/\s+/g, " ").trim();
const cellText = (v) => String(v == null ? "" : v).normalize("NFKC").replace(/\s+/g, " ").trim();

export function sheetFileId(url) {
  const m = String(url || "").match(/\/d\/([a-zA-Z0-9_-]{15,})/) || String(url || "").match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
  return m ? m[1] : null;
}

// Thử tải file dưới dạng .xlsx: Google Sheet thật (export) hoặc file .xlsx nằm trong Drive (download).
async function downloadSheet(url, fetchImpl) {
  const id = sheetFileId(url);
  if (!id) throw new Error("Link Google Sheet không hợp lệ");
  const tries = [
    "https://docs.google.com/spreadsheets/d/" + id + "/export?format=xlsx",
    "https://drive.google.com/uc?export=download&id=" + id,
    "https://drive.usercontent.google.com/download?id=" + id + "&export=download&confirm=t",
  ];
  for (const u of tries) {
    try {
      const res = await fetchImpl(u, { redirect: "follow" });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return buf; // "PK" = file xlsx (zip)
    } catch (e) { /* thử cách kế tiếp */ }
  }
  throw new Error("Không đọc được file. Hãy mở quyền chia sẻ: Share → Truy cập chung → \"Bất kỳ ai có đường liên kết\" (Người xem)");
}

function parseDate(t) {
  const m = cellText(t).match(/(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}
function parseTimes(t) {
  const times = cellText(t).match(/\d{1,2}:\d{2}/g) || [];
  const f = (x) => (x ? x.padStart(5, "0") : "");
  return { start: f(times[0]), end: f(times[1]) };
}
const normPlace = (t) => cellText(t).replace(/\s+/g, "").replace(/スポーツルーム/g, "").replace(/区民/g, "");

// Trả về { rows:[...], skipped:n }. Bỏ qua dòng Chú Thích "Sân Tập", dòng không có ngày. KHÔNG lấy cột Account.
export function parseSheetBuffer(buf) {
  const wb = XLSX.read(buf, { type: "buffer", cellDates: false });
  const maps = [];
  const rows = [];
  let skipped = 0;
  for (const name of wb.SheetNames) {
    const grid = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: "" });
    if (/^map$/i.test(name.trim())) {
      for (const r of grid) {
        const place = cellText(r[0]), link = cellText(r[1]);
        if (place && /^https?:\/\//i.test(link)) maps.push({ key: normPlace(place), url: link });
      }
      continue;
    }
    const hi = grid.findIndex((r) => r.some((c) => stripVi(c) === "ngay"));
    if (hi < 0) continue;
    const col = {};
    grid[hi].forEach((c, i) => { const k = stripVi(c); if (k && !(k in col)) col[k] = i; });
    const get = (r, ...keys) => { for (const k of keys) if (k in col) return r[col[k]]; return ""; };
    for (const r of grid.slice(hi + 1)) {
      const date = parseDate(get(r, "ngay"));
      if (!date) continue;
      const note = cellText(get(r, "chu thich"));
      if (SKIP_NOTE.test(note)) { skipped++; continue; }
      const { start, end } = parseTimes(get(r, "thoi gian"));
      const place = cellText(get(r, "san"));
      const optNum = (...k) => { const v = cellText(get(r, ...k)).replace(/[^\d]/g, ""); return v === "" ? null : parseInt(v, 10); };
      rows.push({
        date, start, end, place,
        booker: cellText(get(r, "lay san")).slice(0, 60),
        sheetNote: note.slice(0, 300),
        courts: optNum("so san"), fee: optNum("phi", "phi/nguoi"), max: optNum("toi da", "so nguoi toi da"),
      });
    }
  }
  const findMap = (place) => {
    const k = normPlace(place);
    if (!k) return "";
    const hit = maps.find((m) => m.key === k) || maps.find((m) => m.key.startsWith(k) || k.startsWith(m.key));
    return hit ? hit.url : "";
  };
  rows.forEach((r) => { r.mapUrl = findMap(r.place); });
  return { rows, skipped };
}

async function getMeta(store) {
  return (await store.get("meta", { type: "json" })) || {};
}

// Đồng bộ các buổi từ Sheet vào store. Giữ nguyên người đăng ký + phần admin đã chỉnh (số sân/phí/tối đa/giày/ghi chú/đóng/ẩn).
export async function syncFromSheet(store, now, fetchImpl) {
  const meta = await getMeta(store);
  const url = meta.sheetUrl || DEFAULT_SHEET_URL;
  const today = todayJst(now);
  try {
    const buf = await downloadSheet(url, fetchImpl);
    const { rows, skipped } = parseSheetBuffer(buf);
    const upcoming = rows.filter((r) => r.date >= today);
    const existing = (await listEvents(store)).filter((e) => e.src === "sheet");
    const free = new Set(existing.map((e) => e.id));
    const take = (pred) => { const e = existing.find((x) => free.has(x.id) && pred(x)); if (e) free.delete(e.id); return e; };
    let added = 0, updated = 0;
    for (const r of upcoming) {
      const m = take((e) => e.date === r.date && e.place === r.place && e.start === r.start)
        || take((e) => e.date === r.date && e.place === r.place)
        || take((e) => e.date === r.date && e.start === r.start);
      const fromSheet = { date: r.date, start: r.start, end: r.end, place: r.place, mapUrl: r.mapUrl, booker: r.booker, sheetNote: r.sheetNote, gone: false };
      if (r.courts != null) fromSheet.courts = r.courts;
      if (r.fee != null) fromSheet.fee = r.fee;
      if (r.max != null) fromSheet.max = r.max;
      if (m) {
        await mutate(store, "ev_" + m.id, (ev) => ({ data: { ...ev, ...fromSheet } }));
        updated++;
      } else {
        const id = randomUUID().replace(/-/g, "").slice(0, 12);
        await store.setJSON("ev_" + id, {
          id, src: "sheet", courts: null, fee: null, max: 0, shoes: true, note: "", closed: true, hidden: false, regs: [], ...fromSheet, // mới lấy từ Sheet: chỉ xem, admin bấm "Mở đăng ký" thì mọi người mới đăng ký được
        });
        added++;
      }
    }
    let removed = 0, gone = 0;
    for (const id of free) {
      const e = existing.find((x) => x.id === id);
      if (e.date < today) continue; // buổi đã qua: để nguyên
      if ((e.regs || []).length === 0) { await store.delete("ev_" + id); removed++; }
      else { await mutate(store, "ev_" + id, (ev) => ({ data: { ...ev, gone: true } })); gone++; }
    }
    const result = { at: now.toISOString(), ok: true, added, updated, removed, gone, skipped, total: upcoming.length };
    await store.setJSON("meta", { ...meta, sheetUrl: url, last: result });
    return result;
  } catch (err) {
    const result = { at: now.toISOString(), ok: false, error: String(err && err.message || err) };
    await store.setJSON("meta", { ...meta, sheetUrl: url, last: result });
    return result;
  }
}

// ---------- Xuất lịch .ics (thêm vào Google Calendar / Apple / Outlook, hoặc đăng ký theo dõi) ----------
const icsEsc = (t) => String(t == null ? "" : t).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
function icsFold(line) { // dòng tối đa 75 byte, xuống dòng bằng CRLF + dấu cách
  const out = []; let cur = ""; let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > 74) { out.push(cur); cur = " " + ch; bytes = 1 + b; } else { cur += ch; bytes += b; }
  }
  out.push(cur);
  return out.join("\r\n");
}
const pad2 = (n) => String(n).padStart(2, "0");
// Giờ Nhật (UTC+9, không có giờ mùa hè) → chuỗi UTC dạng 20261226T073000Z
function jstToUtcStamp(dateStr, timeStr, addMinutes = 0) {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const [h, mi] = timeStr.split(":").map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d, h - 9, mi) + addMinutes * 60000);
  return t.getUTCFullYear() + pad2(t.getUTCMonth() + 1) + pad2(t.getUTCDate()) + "T" + pad2(t.getUTCHours()) + pad2(t.getUTCMinutes()) + "00Z";
}
export function buildIcs(events, origin, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Tozai Bado//Lich san//VI", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Tozai Bado - Lịch chơi cầu lông", "X-WR-TIMEZONE:Asia/Tokyo", "REFRESH-INTERVAL;VALUE=DURATION:PT6H", "X-PUBLISHED-TTL:PT6H"];
  for (const e of events) {
    const link = origin + "/lich?buoi=" + e.id;
    const desc = [
      e.closed ? "Buổi này chưa mở đăng ký." : "Đăng ký tại: " + link,
      e.courts ? "Số sân: " + e.courts : "", e.fee != null ? "Phí: " + (e.fee ? "¥" + e.fee + "/người" : "miễn phí") : "",
      e.max > 0 ? "Tối đa " + e.max + " người" : "", e.shoes ? "Nhớ mang giày cầu lông vào sân" : "",
      e.sheetNote || "", e.note || "", e.mapUrl ? "Bản đồ: " + e.mapUrl : "",
    ].filter(Boolean).join("\n");
    L.push("BEGIN:VEVENT", "UID:" + e.id + "@tozai-bado", "DTSTAMP:" + stamp);
    if (e.start) {
      const startMin = (+e.start.slice(0, 2)) * 60 + (+e.start.slice(3, 5));
      let dur = 120;
      if (e.end) { dur = (+e.end.slice(0, 2)) * 60 + (+e.end.slice(3, 5)) - startMin; if (dur <= 0) dur += 1440; }
      L.push("DTSTART:" + jstToUtcStamp(e.date, e.start), "DTEND:" + jstToUtcStamp(e.date, e.start, dur));
    } else {
      const [y, mo, d] = e.date.split("-").map(Number);
      const nx = new Date(Date.UTC(y, mo - 1, d + 1));
      L.push("DTSTART;VALUE=DATE:" + e.date.replace(/-/g, ""), "DTEND;VALUE=DATE:" + nx.getUTCFullYear() + pad2(nx.getUTCMonth() + 1) + pad2(nx.getUTCDate()));
    }
    L.push("SUMMARY:" + icsEsc("🏸 Tozai Bado" + (e.place ? " – " + e.place : "")));
    if (e.place) L.push("LOCATION:" + icsEsc(e.place));
    L.push("DESCRIPTION:" + icsEsc(desc), "URL:" + link, "TRANSP:OPAQUE");
    if (e.start) {
      L.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Sắp đến giờ chơi cầu lông", "TRIGGER:-PT2H", "END:VALARM");
      L.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Mai chơi cầu lông nhé", "TRIGGER:-P1D", "END:VALARM");
    }
    L.push("END:VEVENT");
  }
  L.push("END:VCALENDAR");
  return L.map(icsFold).join("\r\n") + "\r\n";
}

export async function handle(req, store, now = new Date(), deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const url = new URL(req.url);
  const today = todayJst(now);
  const admin = isAdmin(req);

  if (req.method === "GET") {
    const wantAdmin = url.searchParams.get("admin") === "1";
    if (wantAdmin && !admin) return reply({ ok: false, error: "bad_pin", message: "Sai mã PIN" }, 401);
    // Tự cập nhật từ Google Sheet nếu bản trên máy chủ đã cũ (không làm trang chậm quá 8 giây)
    let meta = await getMeta(store);
    const lastAt = meta.last && meta.last.at ? Date.parse(meta.last.at) : 0;
    if (!wantAdmin && now.getTime() - lastAt > SYNC_EVERY_MS) {
      await Promise.race([syncFromSheet(store, now, fetchImpl), new Promise((r) => setTimeout(r, 8000))]);
      meta = await getMeta(store);
    }
    const docs = await listEvents(store);
    docs.sort((a, b) => (a.date + (a.start || "")).localeCompare(b.date + (b.start || "")));
    if (wantAdmin) {
      return reply({ ok: true, today, sheetUrl: meta.sheetUrl || DEFAULT_SHEET_URL, sync: meta.last || null, events: docs.map((d) => ({ ...d, past: d.date < today })) });
    }
    const upcoming = docs.filter((d) => d.date >= today && !d.hidden).map((d) => publicView(d, today, now));
    if (url.searchParams.get("format") === "ics") {
      return new Response(buildIcs(upcoming, url.origin, now), {
        status: 200,
        headers: { "content-type": "text/calendar; charset=utf-8", "content-disposition": 'inline; filename="tozai-bado.ics"', "cache-control": "public, max-age=900" },
      });
    }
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
      if (ev.closed || ev.date < today) return { error: "closed", status: 409, message: "Buổi này chưa mở đăng ký" };
      const regs = ev.regs || [];
      if (regs.some((x) => normName(x.name) === normName(name))) return { error: "duplicate", status: 409, message: "Tên này đã đăng ký rồi" };
      if (regs.filter((x) => x.token === token).length >= MAX_PER_TOKEN) return { error: "too_many", status: 429, message: "Một thiết bị chỉ đăng ký tối đa " + MAX_PER_TOKEN + " tên" };
      if (ev.max > 0 && regs.length >= ev.max) return { error: "full", status: 409, message: "Buổi này đã đủ " + ev.max + " người" };
      regs.push({ name, token, at: new Date().toISOString() });
      return { data: { ...ev, regs } };
    });
    if (r.status !== 200) return reply(r.body, r.status);
    return reply({ ok: true, event: publicView(r.body.data, today, now) });
  }

  if (action === "cancel") {
    const token = cleanText(body.token, 64);
    const name = body.name ? normName(cleanText(body.name, MAX_NAME)) : null;
    if (!token) return reply({ ok: false, error: "bad_token" }, 400);
    const r = await mutate(store, "ev_" + cleanText(body.eventId, 40), (ev) => {
      const dl = cancelDeadline(ev);
      if (dl && now.getTime() > dl.getTime()) return { error: "too_late", status: 403, message: "Đã quá hạn tự huỷ (trước buổi chơi " + CANCEL_BEFORE_H + " giờ). Vui lòng liên hệ Admin: " + ADMIN_NAMES.join(", ") + "." };
      const before = (ev.regs || []).length;
      const regs = (ev.regs || []).filter((x) => !(x.token === token && (!name || normName(x.name) === name)));
      if (regs.length === before) return { error: "not_yours", status: 403, message: "Chỉ huỷ được tên đăng ký từ thiết bị này" };
      return { data: { ...ev, regs } };
    });
    if (r.status !== 200) return reply(r.body, r.status);
    return reply({ ok: true, event: publicView(r.body.data, today, now) });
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

  if (action === "setSheet") {
    const u = cleanText(body.url, 300);
    if (!sheetFileId(u)) return reply({ ok: false, error: "bad_url", message: "Link Google Sheet không hợp lệ" }, 400);
    const meta = await getMeta(store);
    await store.setJSON("meta", { ...meta, sheetUrl: u });
    return reply({ ok: true });
  }

  if (action === "syncSheet") {
    const result = await syncFromSheet(store, now, fetchImpl);
    return reply({ ok: result.ok, sync: result, message: result.ok ? undefined : result.error }, result.ok ? 200 : 502);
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

  if (action === "adminAddMany") {
    const names = (Array.isArray(body.names) ? body.names : []).map((n) => cleanText(n, MAX_NAME)).filter(Boolean).slice(0, 200);
    if (!names.length) return reply({ ok: false, error: "bad_name", message: "Chưa có tên nào" }, 400);
    let added = 0, dup = [];
    const r = await mutate(store, "ev_" + cleanText(body.eventId, 40), (ev) => {
      added = 0; dup = [];
      const regs = (ev.regs || []).slice();
      for (const name of names) {
        if (regs.some((x) => normName(x.name) === normName(name))) { dup.push(name); continue; }
        regs.push({ name, token: "admin", at: new Date().toISOString() }); // admin nhập trước: không bị giới hạn tối đa, kể cả khi chưa mở đăng ký
        added++;
      }
      return { data: { ...ev, regs } };
    });
    return r.status === 200 ? reply({ ok: true, added, duplicates: dup, event: r.body.data }) : reply(r.body, r.status);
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
