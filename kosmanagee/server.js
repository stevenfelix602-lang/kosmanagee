// KosManage backend - tanpa dependensi eksternal.
// Butuh Node.js >= 22.13  (pakai node:sqlite bawaan)
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (_) {
  console.error('Node.js kamu terlalu lama. Install Node.js 22.13 atau lebih baru (https://nodejs.org).');
  process.exit(1);
}

// ---------- Konfigurasi ----------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TOKEN_TTL_SEC = 60 * 60 * 24 * 7; // token berlaku 7 hari
const MAX_BODY = 100 * 1024;            // batas body request 100 KB

fs.mkdirSync(DATA_DIR, { recursive: true });

// Secret untuk menandatangani token. Dari env, atau dibuat otomatis & disimpan.
function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const f = path.join(DATA_DIR, '.secret');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  const s = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}
const SECRET = loadSecret();

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'kosmanage.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nama TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tipe TEXT NOT NULL CHECK (tipe IN ('masuk','keluar')),
    nominal INTEGER NOT NULL CHECK (nominal > 0),
    kategori TEXT NOT NULL,
    keterangan TEXT NOT NULL,
    tanggal TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    nama TEXT NOT NULL,
    nominal INTEGER NOT NULL CHECK (nominal > 0),
    jatuh_tempo TEXT NOT NULL,
    recurring INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'belum' CHECK (status IN ('belum','lunas'))
  );
  CREATE TABLE IF NOT EXISTS savings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    nama TEXT NOT NULL,
    target INTEGER NOT NULL CHECK (target > 0),
    terkumpul INTEGER NOT NULL DEFAULT 0 CHECK (terkumpul >= 0)
  );
  CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id);
  CREATE INDEX IF NOT EXISTS idx_bills_user ON bills(user_id);
  CREATE INDEX IF NOT EXISTS idx_sav_user ON savings(user_id);
`);

// ---------- Helper umum ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function signToken(userId) {
  const payload = b64u(JSON.stringify({ uid: userId, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC }));
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(payload).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!data.exp || data.exp < Date.now() / 1000) return null;
    return data.uid;
  } catch (_) { return null; }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function checkPassword(password, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const isPosInt = (n) => Number.isInteger(n) && n > 0;
const cleanText = (s, max = 100) => (typeof s === 'string' ? s.trim().slice(0, max) : '');
const isEmail = (s) => typeof s === 'string' && s.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

function nextMonthDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m, 1);
  const ny = dt.getFullYear();
  const nm = String(dt.getMonth() + 1).padStart(2, '0');
  const maxDay = new Date(ny, dt.getMonth() + 1, 0).getDate();
  return `${ny}-${nm}-${String(Math.min(d, maxDay)).padStart(2, '0')}`;
}

// Bentuk data disesuaikan dengan yang diharapkan frontend (camelCase)
const toTx = (r) => ({ id: r.id, tipe: r.tipe, nominal: r.nominal, kategori: r.kategori, keterangan: r.keterangan, tanggal: r.tanggal });
const toBill = (r) => ({ id: r.id, nama: r.nama, nominal: r.nominal, jatuhTempo: r.jatuh_tempo, recurring: !!r.recurring, status: r.status });
const toSav = (r) => ({ id: r.id, nama: r.nama, target: r.target, terkumpul: r.terkumpul });

// ---------- Query (prepared statements) ----------
const q = {
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  userById: db.prepare('SELECT id, nama, email FROM users WHERE id = ?'),
  insertUser: db.prepare('INSERT INTO users (nama, email, password_hash) VALUES (?, ?, ?)'),

  listTx: db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY tanggal DESC, id DESC'),
  insertTx: db.prepare('INSERT INTO transactions (user_id, tipe, nominal, kategori, keterangan, tanggal) VALUES (?,?,?,?,?,?)'),
  deleteTx: db.prepare('DELETE FROM transactions WHERE id = ? AND user_id = ?'),

  listBills: db.prepare('SELECT * FROM bills WHERE user_id = ? ORDER BY jatuh_tempo DESC, id DESC'),
  insertBill: db.prepare('INSERT INTO bills (user_id, nama, nominal, jatuh_tempo, recurring, status) VALUES (?,?,?,?,?,?)'),
  setBillStatus: db.prepare('UPDATE bills SET status = ? WHERE id = ? AND user_id = ?'),
  deleteBill: db.prepare('DELETE FROM bills WHERE id = ? AND user_id = ?'),
  billExists: db.prepare('SELECT 1 FROM bills WHERE user_id = ? AND nama = ? AND jatuh_tempo = ?'),

  listSav: db.prepare('SELECT * FROM savings WHERE user_id = ? ORDER BY id DESC'),
  insertSav: db.prepare('INSERT INTO savings (user_id, nama, target, terkumpul) VALUES (?,?,?,?)'),
  depositSav: db.prepare('UPDATE savings SET terkumpul = terkumpul + ? WHERE id = ? AND user_id = ?'),
  deleteSav: db.prepare('DELETE FROM savings WHERE id = ? AND user_id = ?'),
};

// ---------- Rate limit sederhana untuk login/daftar ----------
const attempts = new Map(); // ip -> { count, resetAt }
function rateLimitAuth(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || rec.resetAt < now) { attempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 }); return; }
  if (++rec.count > 20) throw new HttpError(429, 'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.');
}
setInterval(() => { const n = Date.now(); for (const [k, v] of attempts) if (v.resetAt < n) attempts.delete(k); }, 10 * 60 * 1000).unref();

// ---------- Routing ----------
// Setiap handler: (ctx) => data.  ctx = { body, params, userId, ip }
const routes = [];
const route = (method, pattern, auth, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, auth, handler });
};
const idParam = (v) => { const n = Number(v); if (!isPosInt(n)) throw new HttpError(400, 'ID tidak valid.'); return n; };

route('GET', '/api/health', false, () => ({ ok: true }));

route('POST', '/api/auth/register', false, ({ body, ip }) => {
  rateLimitAuth(ip);
  const nama = cleanText(body.nama, 60);
  const email = cleanText(body.email, 120).toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';
  if (!nama) throw new HttpError(400, 'Nama wajib diisi.');
  if (!isEmail(email)) throw new HttpError(400, 'Format email tidak valid.');
  if (password.length < 6 || password.length > 200) throw new HttpError(400, 'Password minimal 6 karakter.');
  if (q.userByEmail.get(email)) throw new HttpError(409, 'Email sudah terdaftar.');
  const { lastInsertRowid } = q.insertUser.run(nama, email, hashPassword(password));
  const id = Number(lastInsertRowid);
  return { status: 201, data: { user: { id, nama, email }, token: signToken(id) } };
});

route('POST', '/api/auth/login', false, ({ body, ip }) => {
  rateLimitAuth(ip);
  const email = cleanText(body.email, 120).toLowerCase();
  const password = typeof body.password === 'string' ? body.password : '';
  const u = q.userByEmail.get(email);
  if (!u || !checkPassword(password, u.password_hash)) throw new HttpError(401, 'Email atau password salah.');
  return { user: { id: u.id, nama: u.nama, email: u.email }, token: signToken(u.id) };
});

route('GET', '/api/state', true, ({ userId }) => ({
  transactions: q.listTx.all(userId).map(toTx),
  bills: q.listBills.all(userId).map(toBill),
  savings: q.listSav.all(userId).map(toSav),
}));

// --- Transaksi ---
route('POST', '/api/transactions', true, ({ body, userId }) => {
  const tipe = body.tipe;
  const nominal = Number(body.nominal);
  const kategori = cleanText(body.kategori, 40);
  const keterangan = cleanText(body.keterangan, 120);
  if (!['masuk', 'keluar'].includes(tipe)) throw new HttpError(400, 'Tipe harus "masuk" atau "keluar".');
  if (!isPosInt(nominal)) throw new HttpError(400, 'Nominal harus bilangan bulat lebih dari 0.');
  if (!kategori || !keterangan) throw new HttpError(400, 'Kategori dan keterangan wajib diisi.');
  if (!isDate(body.tanggal)) throw new HttpError(400, 'Tanggal tidak valid (YYYY-MM-DD).');
  const { lastInsertRowid } = q.insertTx.run(userId, tipe, nominal, kategori, keterangan, body.tanggal);
  return { status: 201, data: { id: Number(lastInsertRowid) } };
});
route('DELETE', '/api/transactions/:id', true, ({ params, userId }) => {
  const r = q.deleteTx.run(idParam(params.id), userId);
  if (!r.changes) throw new HttpError(404, 'Transaksi tidak ditemukan.');
  return { ok: true };
});

// --- Tagihan ---
route('POST', '/api/bills', true, ({ body, userId }) => {
  const nama = cleanText(body.nama, 80);
  const nominal = Number(body.nominal);
  if (!nama) throw new HttpError(400, 'Nama tagihan wajib diisi.');
  if (!isPosInt(nominal)) throw new HttpError(400, 'Nominal harus bilangan bulat lebih dari 0.');
  if (!isDate(body.jatuhTempo)) throw new HttpError(400, 'Tanggal jatuh tempo tidak valid.');
  const status = body.status === 'lunas' ? 'lunas' : 'belum';
  const { lastInsertRowid } = q.insertBill.run(userId, nama, nominal, body.jatuhTempo, body.recurring ? 1 : 0, status);
  return { status: 201, data: { id: Number(lastInsertRowid) } };
});
// Harus didaftarkan sebelum '/api/bills/:id' agar tidak tertangkap sebagai :id
route('POST', '/api/bills/generate-recurring', true, ({ userId }) => {
  let added = 0;
  const recurring = q.listBills.all(userId).filter((b) => b.recurring);
  db.exec('BEGIN');
  try {
    for (const b of recurring) {
      const next = nextMonthDate(b.jatuh_tempo);
      if (!q.billExists.get(userId, b.nama, next)) {
        q.insertBill.run(userId, b.nama, b.nominal, next, 1, 'belum');
        added++;
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { added };
});
route('PATCH', '/api/bills/:id', true, ({ params, body, userId }) => {
  if (!['belum', 'lunas'].includes(body.status)) throw new HttpError(400, 'Status harus "belum" atau "lunas".');
  const r = q.setBillStatus.run(body.status, idParam(params.id), userId);
  if (!r.changes) throw new HttpError(404, 'Tagihan tidak ditemukan.');
  return { ok: true };
});
route('DELETE', '/api/bills/:id', true, ({ params, userId }) => {
  const r = q.deleteBill.run(idParam(params.id), userId);
  if (!r.changes) throw new HttpError(404, 'Tagihan tidak ditemukan.');
  return { ok: true };
});

// --- Tabungan ---
route('POST', '/api/savings', true, ({ body, userId }) => {
  const nama = cleanText(body.nama, 80);
  const target = Number(body.target);
  const terkumpul = Number(body.terkumpul || 0);
  if (!nama) throw new HttpError(400, 'Nama target wajib diisi.');
  if (!isPosInt(target)) throw new HttpError(400, 'Target harus bilangan bulat lebih dari 0.');
  if (!Number.isInteger(terkumpul) || terkumpul < 0) throw new HttpError(400, 'Terkumpul tidak valid.');
  const { lastInsertRowid } = q.insertSav.run(userId, nama, target, terkumpul);
  return { status: 201, data: { id: Number(lastInsertRowid) } };
});
route('POST', '/api/savings/:id/deposit', true, ({ params, body, userId }) => {
  const amount = Number(body.amount);
  if (!isPosInt(amount)) throw new HttpError(400, 'Jumlah setoran harus lebih dari 0.');
  const r = q.depositSav.run(amount, idParam(params.id), userId);
  if (!r.changes) throw new HttpError(404, 'Target tabungan tidak ditemukan.');
  return { ok: true };
});
route('DELETE', '/api/savings/:id', true, ({ params, userId }) => {
  const r = q.deleteSav.run(idParam(params.id), userId);
  if (!r.changes) throw new HttpError(404, 'Target tabungan tidak ditemukan.');
  return { ok: true };
});

// ---------- File statis (frontend) ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403).end('Forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Tidak ditemukan'); return; }
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' };
    // sw.js & manifest harus selalu dicek ulang agar update aplikasi cepat sampai ke pengguna
    if (urlPath === '/sw.js' || urlPath === '/manifest.webmanifest' || urlPath === '/index.html') headers['Cache-Control'] = 'no-cache';
    else if (urlPath.startsWith('/icons/')) headers['Cache-Control'] = 'public, max-age=86400';
    res.writeHead(200, headers);
    res.end(buf);
  });
}

// ---------- Server ----------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'Data terlalu besar.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (_) { reject(new HttpError(400, 'Body harus JSON yang valid.')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
    return serveStatic(req, res);
  }
  try {
    const r = routes.find((rt) => rt.method === req.method && rt.re.test(pathname));
    if (!r) {
      if (routes.some((rt) => rt.re.test(pathname))) throw new HttpError(405, 'Method tidak diizinkan.');
      throw new HttpError(404, 'Endpoint tidak ditemukan.');
    }
    const params = {};
    const m = pathname.match(r.re);
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });

    let userId = null;
    if (r.auth) {
      const h = req.headers.authorization || '';
      userId = h.startsWith('Bearer ') ? verifyToken(h.slice(7)) : null;
      if (!userId || !q.userById.get(userId)) throw new HttpError(401, 'Sesi berakhir, silakan masuk lagi.');
    }
    const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
    const out = await r.handler({ body, params, userId, ip: req.socket.remoteAddress });
    if (out && out.status && out.data) sendJson(res, out.status, out.data);
    else sendJson(res, 200, out);
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { message: e.message });
    console.error(e);
    sendJson(res, 500, { message: 'Terjadi kesalahan di server.' });
  }
});

server.listen(PORT, () => console.log(`KosManage jalan di http://localhost:${PORT}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { server.close(() => { db.close(); process.exit(0); }); });
}
