// api/kasir/orders.js - API kasir Esthio (Vercel Serverless Function)
//
//   GET  /api/kasir/orders?from=YYYY-MM-DD&to=YYYY-MM-DD  -> { orders: [...] }   (default: hari ini)
//   POST /api/kasir/orders  { order: {...} }                -> simpan pesanan (aman dikirim ulang)
//   POST /api/kasir/orders  { action: "void", id, tanggal } -> batalkan pesanan (tetap tercatat)
//
// Semua permintaan wajib mengirim header  X-Kasir-Pin  yang cocok dengan variabel lingkungan KASIR_PIN.
// Penyimpanan: Redis (Upstash) - sama dengan yang dipakai fitur review (KV_REST_API_URL / KV_REST_API_TOKEN
// atau UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN). Tidak perlu install paket apa pun.

const crypto = require('crypto');

const DAY_KEY = (d) => 'kasir:orders:' + d;          // satu hash per hari: id pesanan -> JSON
const MAX_RANGE_DAYS = 93;
const MAX_FAILS = 10;                                 // salah PIN maksimal per perangkat ...
const FAIL_WINDOW = 600;                              // ... dalam 10 menit (detik)

function redisConfig() {
  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  return url && token ? { url, token } : null;
}

async function redis(cfg, commands) {
  const res = await fetch(cfg.url + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error('Redis HTTP ' + res.status);
  const data = await res.json();
  return data.map((item) => {
    if (item && item.error) throw new Error(item.error);
    return item ? item.result : null;
  });
}

function send(res, status, body, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  Object.entries(extraHeaders || {}).forEach(([k, v]) => res.setHeader(k, v));
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const b = req.body;
  if (b !== undefined && b !== null) {
    if (typeof b === 'object' && !Buffer.isBuffer(b)) return b;
    try { return JSON.parse(Buffer.isBuffer(b) ? b.toString('utf8') : String(b)); } catch (e) { return null; }
  }
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 50000) { req.destroy(); resolve(null); } });
    req.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
function pinMatches(given) {
  const expected = String(process.env.KASIR_PIN || '');
  return crypto.timingSafeEqual(sha('esthio-kasir|' + given), sha('esthio-kasir|' + expected));
}

function clientHash(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || (req.socket && req.socket.remoteAddress) || 'unknown';
  return crypto.createHash('sha256').update(ip + '|esthio-kasir').digest('hex').slice(0, 24);
}

function clean(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));

// Tanggal menurut WIB (Asia/Jakarta)
function jakartaDate(d) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(d); }
  catch (e) { return new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10); }
}

function datesBetween(from, to) {
  const out = [];
  const end = Date.parse(to + 'T00:00:00Z');
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= end; t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
    if (out.length > MAX_RANGE_DAYS) break;
  }
  return out;
}

// Periksa & rapikan pesanan dari kasir. Subtotal / total / kembalian dihitung ulang di server.
function normalizeOrder(o) {
  if (!o || typeof o !== 'object') return { error: 'Data pesanan tidak valid.' };

  const id = String(o.id || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return { error: 'ID pesanan tidak valid.' };

  const when = new Date(o.waktu);
  if (Number.isNaN(when.getTime())) return { error: 'Waktu pesanan tidak valid.' };
  if (when.getTime() > Date.now() + 36 * 3600 * 1000) return { error: 'Waktu pesanan tidak valid.' };

  if (!Array.isArray(o.items) || o.items.length < 1 || o.items.length > 50) return { error: 'Pesanan harus berisi 1 sampai 50 jenis item.' };
  const items = [];
  for (const it of o.items) {
    const harga = Number(it && it.harga), qty = Number(it && it.qty);
    const itemId = clean(it && it.id, 40), nama = clean(it && it.nama, 80);
    if (!itemId || !nama || !isInt(harga, 0, 10000000) || !isInt(qty, 1, 999)) return { error: 'Item pesanan tidak valid.' };
    items.push({ id: itemId, nama, harga, qty });
  }

  const subtotal = items.reduce((s, it) => s + it.harga * it.qty, 0);
  const diskon = Number(o.diskon || 0);
  if (!isInt(diskon, 0, subtotal)) return { error: 'Diskon tidak valid.' };
  const total = subtotal - diskon;

  const metode = String(o.metode || '');
  if (metode !== 'tunai' && metode !== 'qris') return { error: 'Metode pembayaran harus tunai atau qris.' };

  let bayar = total, kembalian = 0;
  if (metode === 'tunai') {
    bayar = Number(o.bayar);
    if (!isInt(bayar, total, 1000000000)) return { error: 'Uang yang diterima kurang dari total.' };
    kembalian = bayar - total;
  }

  const order = {
    id,
    waktu: when.toISOString(),
    tanggal: jakartaDate(when),
    nama: clean(o.nama, 60) || 'Pelanggan',
    items,
    subtotal,
    diskon,
    total,
    metode,
    bayar,
    kembalian,
  };
  const pairs = Number(o.promoPaket);
  if (isInt(pairs, 1, 999)) order.promoPaket = pairs;
  return { order };
}

function parseOrders(rawList) {
  const out = [];
  (rawList || []).forEach((raw) => {
    try {
      const r = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (r && r.id && r.waktu) out.push(r);
    } catch (e) { /* lewati data rusak */ }
  });
  return out;
}

module.exports = async function handler(req, res) {
  const cfg = redisConfig();
  const pinSet = !!process.env.KASIR_PIN;

  if (!cfg) return send(res, 503, { configured: false, reason: 'redis', message: 'Database belum tersambung.' });
  if (!pinSet) return send(res, 503, { configured: false, reason: 'pin', message: 'KASIR_PIN belum diatur di Vercel.' });
  if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { message: 'Method tidak diizinkan.' }, { Allow: 'GET, POST' });

  try {
    // ---------- cek PIN (dengan batas percobaan salah) ----------
    const failKey = 'kasir:fail:' + clientHash(req);
    const [fails] = await redis(cfg, [['GET', failKey]]);
    if (Number(fails || 0) >= MAX_FAILS) {
      return send(res, 429, { message: 'Terlalu banyak PIN salah. Coba lagi beberapa menit lagi.' }, { 'Retry-After': String(FAIL_WINDOW) });
    }
    const given = String(req.headers['x-kasir-pin'] || '');
    if (!given) return send(res, 401, { message: 'Masukkan PIN.' });            // belum mengisi PIN: bukan percobaan salah
    if (!pinMatches(given)) {
      await redis(cfg, [['INCR', failKey], ['EXPIRE', failKey, FAIL_WINDOW]]);
      return send(res, 401, { message: 'PIN salah.' });
    }
    if (Number(fails || 0) > 0) await redis(cfg, [['DEL', failKey]]);           // PIN benar: hitungan salah dihapus

    // ---------- GET: daftar pesanan ----------
    if (req.method === 'GET') {
      const q = new URL(req.url, 'http://localhost').searchParams;
      const today = jakartaDate(new Date());
      const from = q.get('from') || today;
      const to = q.get('to') || from;
      if (!isDate(from) || !isDate(to) || from > to) return send(res, 400, { message: 'Rentang tanggal tidak valid.' });
      const days = datesBetween(from, to);
      if (days.length > MAX_RANGE_DAYS) return send(res, 400, { message: 'Rentang maksimal ' + MAX_RANGE_DAYS + ' hari.' });

      const results = await redis(cfg, days.map((d) => ['HVALS', DAY_KEY(d)]));
      const orders = [];
      results.forEach((list) => orders.push(...parseOrders(list)));
      orders.sort((a, b) => (a.waktu < b.waktu ? -1 : a.waktu > b.waktu ? 1 : 0));
      return send(res, 200, { orders, from, to });
    }

    // ---------- POST ----------
    const input = await readJson(req);
    if (!input || typeof input !== 'object') return send(res, 400, { success: false, message: 'Data tidak valid.' });

    if (input.action === 'void') {
      const id = String(input.id || ''), tanggal = String(input.tanggal || '');
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(id) || !isDate(tanggal)) return send(res, 400, { success: false, message: 'Data pembatalan tidak valid.' });
      const [raw] = await redis(cfg, [['HGET', DAY_KEY(tanggal), id]]);
      if (!raw) return send(res, 404, { success: false, message: 'Pesanan tidak ditemukan.' });
      const order = JSON.parse(raw);
      if (!order.batal) {
        order.batal = true;
        order.dibatalkan = new Date().toISOString();
        await redis(cfg, [['HSET', DAY_KEY(tanggal), id, JSON.stringify(order)]]);
      }
      return send(res, 200, { success: true, order });
    }

    const { order, error } = normalizeOrder(input.order);
    if (error) return send(res, 400, { success: false, message: error });

    // HSETNX: kalau ID sama dikirim ulang (mis. sinyal putus), tidak tercatat dobel
    const [added] = await redis(cfg, [['HSETNX', DAY_KEY(order.tanggal), order.id, JSON.stringify(order)]]);
    if (!added) {
      const [raw] = await redis(cfg, [['HGET', DAY_KEY(order.tanggal), order.id]]);
      return send(res, 200, { success: true, duplicate: true, order: raw ? JSON.parse(raw) : order });
    }
    return send(res, 200, { success: true, order });
  } catch (e) {
    console.error('API kasir gagal:', e.message);
    return send(res, 500, { success: false, message: 'Server bermasalah. Coba lagi.' });
  }
};
