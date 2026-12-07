'use strict';
require('./lib/loadEnv');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const multer = require('multer');
const { WebSocketServer } = require('ws');
const msg = require('./lib/i18n');
const makeStore = require('./lib/sessionStore');
const otp = require('./lib/otp');
const notify = require('./lib/notify');

const PROD = process.env.NODE_ENV === 'production';
const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || 'dev-only-secret-change-me';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || (PROD ? '' : 'ChangeMe-Admin-2026');
if (PROD && (!process.env.SESSION_SECRET || !process.env.ADMIN_PASSWORD)) {
  console.warn('WARNING: set SESSION_SECRET and ADMIN_PASSWORD in production.');
}

/* ------------------------------------------------------------------ database */
const db = new Database(process.env.DB_FILE || 'community-connect.db');
db.pragma('journal_mode=WAL');
db.pragma('foreign_keys=ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,email TEXT NOT NULL UNIQUE,password TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('provider','customer')),phone TEXT,city TEXT,village TEXT,photo TEXT,
 service TEXT,description TEXT,rate REAL DEFAULT 0,plan TEXT DEFAULT 'free',verified INTEGER DEFAULT 0,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT,sender_id INTEGER NOT NULL,receiver_id INTEGER NOT NULL,body TEXT NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS bookings(id INTEGER PRIMARY KEY AUTOINCREMENT,customer_id INTEGER NOT NULL,provider_id INTEGER NOT NULL,service_date TEXT,details TEXT,status TEXT DEFAULT 'pending',created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS reviews(id INTEGER PRIMARY KEY AUTOINCREMENT,customer_id INTEGER NOT NULL,provider_id INTEGER NOT NULL,rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),comment TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(customer_id,provider_id));
CREATE TABLE IF NOT EXISTS favorites(customer_id INTEGER NOT NULL,provider_id INTEGER NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(customer_id,provider_id));
CREATE TABLE IF NOT EXISTS premium_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,provider_id INTEGER NOT NULL,plan TEXT NOT NULL,status TEXT DEFAULT 'pending',created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS gallery_photos(id INTEGER PRIMARY KEY AUTOINCREMENT,provider_id INTEGER NOT NULL,filename TEXT NOT NULL,caption TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS otps(phone TEXT PRIMARY KEY,code_hash TEXT NOT NULL,expires INTEGER NOT NULL,attempts INTEGER DEFAULT 0,last_sent INTEGER NOT NULL);
`);
// Safe migrations: a database created by version 2.0 is upgraded in place.
function addCol(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addCol('users', 'lat', 'REAL');
addCol('users', 'lng', 'REAL');
addCol('users', 'phone_verified', 'INTEGER DEFAULT 0');
addCol('users', 'ver_status', "TEXT DEFAULT 'none'");   // none | pending | approved | rejected
addCol('users', 'ver_doc', 'TEXT');
addCol('users', 'suspended', 'INTEGER DEFAULT 0');
addCol('bookings', 'service_time', 'TEXT');
addCol('bookings', 'address', 'TEXT');
addCol('bookings', 'updated_at', 'TEXT');
addCol('messages', 'read_at', 'TEXT');
addCol('users', 'premium_until', 'TEXT');          // ISO time when Premium ends (30 days per approved payment)
addCol('users', 'premium_reminded', 'INTEGER');     // smallest reminder stage (7 / 3 / 1 days) already sent this period
addCol('users', 'notify_email', 'INTEGER DEFAULT 1');  // provider alerts: email on new booking
addCol('users', 'notify_sms', 'INTEGER DEFAULT 1');    // provider alerts: SMS on new booking
addCol('users', 'lang', "TEXT DEFAULT 'en'");          // language used in email/SMS alerts
addCol('premium_requests', 'utr', 'TEXT');          // UPI transaction / UTR reference entered by the provider
addCol('premium_requests', 'amount', 'REAL');
addCol('premium_requests', 'screenshot', 'TEXT');   // optional payment screenshot (private folder)
addCol('premium_requests', 'updated_at', 'TEXT');
// Premium used to be permanent. Give every existing Premium provider a fresh 30 days so nobody loses it suddenly.
db.prepare("UPDATE users SET premium_until=? WHERE plan='premium' AND premium_until IS NULL").run(new Date(Date.now() + 30 * 864e5).toISOString());
db.exec(`UPDATE users SET ver_status='approved' WHERE verified=1 AND (ver_status IS NULL OR ver_status='none')`);
try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL AND phone!=\'\''); } catch (e) { /* legacy duplicates: checked in code */ }
db.exec('CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(sender_id,receiver_id,id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_gallery_prov ON gallery_photos(provider_id,id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_book_prov ON bookings(provider_id,id)');

const services = ['Plumber', 'Electrician', 'AC Repair', 'Camera Man / Photographer', 'Washing Machine Repair', 'Refrigerator Repair', 'Carpenter', 'Painter', 'Welder', 'Mason', 'Pest Control', 'House Cleaning', 'Gardener', 'RO / Water Purifier Repair', 'TV Repair', 'Laptop / Computer Repair', 'Mobile Repair', 'Bike Mechanic', 'Car Mechanic', 'Packers & Movers', 'Tutor', 'Beauty & Salon', 'Tailor', 'CCTV Installation', 'Water Tank Cleaning', 'Home Appliance Repair', 'Solar Panel Technician', 'Waterproofing', 'Interior Designer', 'Event Planner', 'Other'];
const ADMIN_UPI_ID = (process.env.ADMIN_UPI_ID || '').trim();      // e.g. rohit@okaxis
const ADMIN_UPI_NAME = (process.env.ADMIN_UPI_NAME || 'Community Connect').trim();
const PREMIUM_DAYS = 30, REMIND_DAYS = [7, 3, 1];
const plans = { free: { name: 'Free', price: 0, featured: false }, premium: { name: 'Premium', price: 199, featured: true } };

/* ------------------------------------------------------------------ helpers */
const clean = x => String(x || '').trim();
const num = x => (x === '' || x == null ? null : Number(x));
const validCoord = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
const round = (n, d) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);
const tooMany = (req, res) => res.status(429).json({ error: msg(req, 'too_many') });

function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Tiny in-memory rate limiter (per key, sliding window). Use Redis-backed limiting if you run several servers.
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();
const ip = req => req.ip || req.socket.remoteAddress || 'x';

// Public view: no email, location rounded to ~100 m. Private view (own profile) is exact.
const userView = (u, priv = false) => ({
  id: u.id, name: u.name, role: u.role, phone: u.phone, city: u.city, village: u.village, photo: u.photo,
  service: u.service, description: u.description, rate: u.rate, plan: u.plan, verified: !!u.verified,
  phoneVerified: !!u.phone_verified, lat: priv ? u.lat : round(u.lat, 3), lng: priv ? u.lng : round(u.lng, 3),
  ...(priv ? { email: u.email, verStatus: u.ver_status || 'none', premiumUntil: u.premium_until || null,
    notifyEmail: u.notify_email == null ? true : !!u.notify_email, notifySms: u.notify_sms == null ? true : !!u.notify_sms,
    alertsAvailable: { email: notify.emailConfigured(), sms: notify.smsConfigured() } } : {})
});

/* ------------------------------------------------------------------ app + session */
const app = express();
if (PROD) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self)');
  next();
});
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
const sessionMw = session({
  name: 'cc.sid', secret: SESSION_SECRET, resave: false, saveUninitialized: false, proxy: PROD, store: makeStore(db),
  cookie: { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 7 * 864e5 }
});
app.use(sessionMw);

/* ------------------------------------------------------------------ uploads */
const uploadDir = path.join(__dirname, 'public', 'uploads');
const docDir = path.join(__dirname, 'private', 'docs'); // ID proofs: never served statically
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(docDir, { recursive: true });
const imgOk = f => /\.(jpg|jpeg|png|webp)$/i.test(path.extname(f.originalname));
const mkUpload = dir => multer({
  storage: multer.diskStorage({
    destination: (r, f, cb) => cb(null, dir),
    filename: (r, f, cb) => cb(null, Date.now() + '-' + crypto.randomBytes(6).toString('hex') + path.extname(f.originalname).toLowerCase())
  }),
  limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  fileFilter: (r, f, cb) => cb(imgOk(f) ? null : new Error('upload_img'), imgOk(f))
});
const upload = mkUpload(uploadDir), uploadDoc = mkUpload(docDir);
const GALLERY_MAX = 24, GALLERY_BATCH = 6;   // photos per provider / per upload
const uploadGallery = multer({
  storage: multer.diskStorage({
    destination: (r, f, cb) => cb(null, uploadDir),
    filename: (r, f, cb) => cb(null, 'g-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex') + path.extname(f.originalname).toLowerCase())
  }),
  limits: { fileSize: 3 * 1024 * 1024, files: GALLERY_BATCH },
  fileFilter: (r, f, cb) => cb(imgOk(f) ? null : new Error('upload_img'), imgOk(f))
});
// Check real file signature (JPEG / PNG / WEBP), not just the extension.
function isRealImage(file) {
  try {
    const fd = fs.openSync(file.path, 'r'), b = Buffer.alloc(12); fs.readSync(fd, b, 0, 12, 0); fs.closeSync(fd);
    const jpg = b[0] === 0xFF && b[1] === 0xD8, png = b.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47]));
    const webp = b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP';
    return jpg || png || webp;
  } catch (e) { return false; }
}
const discard = file => { if (file) fs.unlink(file.path, () => {}); };
const photoOf = (req) => (req.file && isRealImage(req.file) ? '/uploads/' + req.file.filename : (discard(req.file), null));

/* ------------------------------------------------------------------ auth middleware */
const getMe = req => db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
const auth = (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: msg(req, 'login_first') });
  const u = getMe(req);
  if (!u || u.suspended) { req.session.destroy(() => {}); return res.status(401).json({ error: msg(req, u ? 'suspended' : 'login_first') }); }
  req.user = u; next();
};
const admin = (req, res, next) => (req.session.isAdmin ? next() : res.status(401).json({ error: msg(req, 'admin_login') }));

/* ------------------------------------------------------------------ real-time hub (WebSocket) */
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const sockets = new Map(); // userId -> Set<ws>
function push(userId, payload) {
  const set = sockets.get(userId); if (!set) return false;
  const data = JSON.stringify(payload);
  let sent = false;
  for (const ws of set) if (ws.readyState === 1) { ws.send(data); sent = true; }
  return sent;
}
server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/ws')) return socket.destroy();
  const origin = req.headers.origin;
  try { if (origin && new URL(origin).host !== req.headers.host) return socket.destroy(); } catch (e) { return socket.destroy(); }
  sessionMw(req, {}, () => {
    const uid = req.session && req.session.userId;
    if (!uid) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => {
      ws.uid = uid; ws.alive = true;
      if (!sockets.has(uid)) sockets.set(uid, new Set());
      sockets.get(uid).add(ws);
      ws.on('pong', () => { ws.alive = true; });
      ws.on('message', raw => {
        let m; try { m = JSON.parse(raw); } catch (e) { return; }
        if (m && m.type === 'typing' && Number.isInteger(m.to) && !limited('typing:' + uid, 20, 10e3)) push(m.to, { type: 'typing', from: uid });
      });
      ws.on('close', () => { const s = sockets.get(uid); if (s) { s.delete(ws); if (!s.size) sockets.delete(uid); } });
    });
  });
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 30e3).unref();

/* ------------------------------------------------------------------ Premium expiry + renewal reminders */
// Premium lasts PREMIUM_DAYS per approved payment. Expired providers drop back to Free; reminders go out 7, 3 and 1 day(s) before the end.
function expirePremiums() {
  try {
    const now = new Date(), iso = now.toISOString();
    const gone = db.prepare("SELECT id FROM users WHERE plan='premium' AND premium_until IS NOT NULL AND premium_until<=?").all(iso);
    if (gone.length) {
      db.prepare("UPDATE users SET plan='free' WHERE plan='premium' AND premium_until IS NOT NULL AND premium_until<=?").run(iso);
      gone.forEach(g => push(g.id, { type: 'premium_expired' }));
    }
    const soon = db.prepare("SELECT id,premium_until,premium_reminded FROM users WHERE plan='premium' AND premium_until>? AND premium_until<=?").all(iso, new Date(now.getTime() + 7 * 864e5).toISOString());
    for (const u of soon) {
      const left = Math.ceil((Date.parse(u.premium_until) - now.getTime()) / 864e5);
      const stage = Math.min(...REMIND_DAYS.filter(d => left <= d));
      if (Number.isFinite(stage) && (u.premium_reminded == null || u.premium_reminded > stage)) {
        db.prepare('UPDATE users SET premium_reminded=? WHERE id=?').run(stage, u.id);
        push(u.id, { type: 'premium_reminder', days: left });
      }
    }
  } catch (e) { console.error('premium expiry job failed:', e.message); }
}
expirePremiums();
setInterval(expirePremiums, 10 * 60e3).unref();

/* ------------------------------------------------------------------ public config + lists */
app.get('/api/config', (req, res) => res.json({ googleMapsKey: process.env.GOOGLE_MAPS_API_KEY || '', mapTilerKey: process.env.MAPTILER_API_KEY || '' }));
app.get('/api/services', (req, res) => res.json(services));
app.get('/api/plans', (req, res) => res.json(plans));

/* ------------------------------------------------------------------ OTP (mobile verification) */
app.post('/api/otp/send', async (req, res) => {
  const phone = otp.normalizePhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: msg(req, 'phone_invalid') });
  if (limited('otp-ip:' + ip(req), 10, 3600e3) || limited('otp-ph:' + phone, 5, 3600e3)) return tooMany(req, res);
  const purpose = clean(req.body.purpose);
  const owner = db.prepare('SELECT id FROM users WHERE phone=?').get(phone);
  if (owner && (purpose === 'register' || (purpose === 'profile' && owner.id !== req.session.userId))) return res.status(400).json({ error: msg(req, 'phone_taken') });
  if (purpose === 'reset' && !owner) return res.json({ ok: true, phone, message: msg(req, 'otp_sent') });
  const prev = db.prepare('SELECT last_sent FROM otps WHERE phone=?').get(phone);
  if (prev && Date.now() - prev.last_sent < 60e3) return res.status(429).json({ error: msg(req, 'otp_wait') });
  const code = otp.newCode();
  try {
    await otp.sendSms(phone, code);
    db.prepare('INSERT INTO otps(phone,code_hash,expires,attempts,last_sent) VALUES(?,?,?,0,?) ON CONFLICT(phone) DO UPDATE SET code_hash=excluded.code_hash,expires=excluded.expires,attempts=0,last_sent=excluded.last_sent')
      .run(phone, otp.hash(phone, code), Date.now() + 5 * 60e3, Date.now());
    res.json({ ok: true, phone, message: msg(req, 'otp_sent') });
  } catch (e) {
    console.error('OTP send failed:', e.message);
    res.status(e.code === 'NOT_CONFIGURED' ? 503 : 502).json({ error: msg(req, e.code === 'NOT_CONFIGURED' ? 'otp_unconfigured' : 'otp_fail') });
  }
});
app.post('/api/otp/verify', (req, res) => {
  const phone = otp.normalizePhone(req.body.phone), code = clean(req.body.code);
  if (!phone) return res.status(400).json({ error: msg(req, 'phone_invalid') });
  if (limited('otpv-ip:' + ip(req), 30, 3600e3)) return tooMany(req, res);
  const row = db.prepare('SELECT * FROM otps WHERE phone=?').get(phone);
  if (!row || row.expires < Date.now() || row.attempts >= 5) return res.status(400).json({ error: msg(req, 'otp_expired') });
  const a = Buffer.from(row.code_hash), b = Buffer.from(otp.hash(phone, code));
  if (!crypto.timingSafeEqual(a, b)) {
    db.prepare('UPDATE otps SET attempts=attempts+1 WHERE phone=?').run(phone);
    return res.status(400).json({ error: msg(req, 'otp_bad') });
  }
  db.prepare('DELETE FROM otps WHERE phone=?').run(phone);
  req.session.verifiedPhone = { phone, exp: Date.now() + 15 * 60e3 };
  res.json({ ok: true, phone, message: msg(req, 'otp_ok') });
});
const phoneVerified = (req, phone) => { const v = req.session.verifiedPhone; return !!(v && v.phone === phone && v.exp > Date.now()); };

/* ------------------------------------------------------------------ accounts */
app.get('/api/me', (req, res) => {
  expirePremiums();
  const u = req.session.userId ? getMe(req) : null;
  res.json({ user: u && !u.suspended ? userView(u, true) : null });
});
app.post('/api/register', upload.single('photo'), async (req, res) => {
  try {
    if (limited('reg:' + ip(req), 10, 3600e3)) { discard(req.file); return tooMany(req, res); }
    const b = req.body, role = clean(b.role), email = clean(b.email).toLowerCase();
    if (!clean(b.name) || !email || !b.password || b.password.length < 8) { discard(req.file); return res.status(400).json({ error: msg(req, 'req_fields') }); }
    if (!['provider', 'customer'].includes(role)) { discard(req.file); return res.status(400).json({ error: msg(req, 'bad_role') }); }
    const phone = otp.normalizePhone(b.phone);
    if (!phone) { discard(req.file); return res.status(400).json({ error: msg(req, 'phone_invalid') }); }
    if (role === 'provider' && (!clean(b.service) || !clean(b.city))) { discard(req.file); return res.status(400).json({ error: msg(req, 'prov_fields') }); }
    if (!phoneVerified(req, phone)) { discard(req.file); return res.status(400).json({ error: msg(req, 'phone_not_verified') }); }
    if (db.prepare('SELECT id FROM users WHERE phone=?').get(phone)) { discard(req.file); return res.status(400).json({ error: msg(req, 'phone_taken') }); }
    const lat = num(b.lat), lng = num(b.lng), hasLoc = validCoord(lat, lng);
    const hash = await bcrypt.hash(b.password, 12);
    const r = db.prepare(`INSERT INTO users(name,email,password,role,phone,phone_verified,city,village,photo,service,description,rate,lat,lng) VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?,?)`)
      .run(clean(b.name).slice(0, 80), email, hash, role, phone, clean(b.city).slice(0, 80), clean(b.village).slice(0, 80), photoOf(req),
        role === 'provider' ? clean(b.service) : null, clean(b.description).slice(0, 600), Math.max(0, Number(b.rate) || 0), hasLoc ? lat : null, hasLoc ? lng : null);
    delete req.session.verifiedPhone;
    req.session.regenerate(err => {
      if (err) return res.status(500).json({ error: msg(req, 'generic') });
      req.session.userId = r.lastInsertRowid;
      db.prepare('UPDATE users SET lang=? WHERE id=?').run(String(req.headers['x-lang'] || '').startsWith('mr') ? 'mr' : 'en', r.lastInsertRowid);
      res.json({ user: userView(db.prepare('SELECT * FROM users WHERE id=?').get(r.lastInsertRowid), true) });
    });
  } catch (e) {
    discard(req.file);
    res.status(400).json({ error: String(e.message).includes('UNIQUE') ? (String(e.message).includes('phone') ? msg(req, 'phone_taken') : msg(req, 'email_taken')) : msg(req, 'generic') });
  }
});
app.post('/api/login', async (req, res) => {
  const email = clean(req.body.email).toLowerCase();
  if (limited('login-ip:' + ip(req), 30, 15 * 60e3) || limited('login-em:' + email, 8, 15 * 60e3)) return tooMany(req, res);
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.password))) return res.status(401).json({ error: msg(req, 'bad_login') });
  if (u.suspended) return res.status(403).json({ error: msg(req, 'suspended') });
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: msg(req, 'generic') });
    req.session.userId = u.id; res.json({ user: userView(u, true) });
  });
});
/* ------------------------------------------------------------------ forgot password (mobile OTP -> new password) */
app.post('/api/password/reset', async (req, res) => {
  const phone = otp.normalizePhone(req.body.phone), code = clean(req.body.code), password = String(req.body.password || '');
  if (!phone) return res.status(400).json({ error: msg(req, 'phone_invalid') });
  if (limited('pwr-ip:' + ip(req), 20, 3600e3) || limited('pwr-ph:' + phone, 10, 3600e3)) return tooMany(req, res);
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: msg(req, 'pw_short') });
  const row = db.prepare('SELECT * FROM otps WHERE phone=?').get(phone);
  const u = db.prepare('SELECT id FROM users WHERE phone=?').get(phone);
  if (!row || !u || row.expires < Date.now() || row.attempts >= 5) return res.status(400).json({ error: msg(req, 'otp_expired') });
  const a = Buffer.from(row.code_hash), b = Buffer.from(otp.hash(phone, code));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    db.prepare('UPDATE otps SET attempts=attempts+1 WHERE phone=?').run(phone);
    return res.status(400).json({ error: msg(req, 'otp_bad') });
  }
  db.prepare('DELETE FROM otps WHERE phone=?').run(phone);
  db.prepare('UPDATE users SET password=? WHERE id=?').run(await bcrypt.hash(password, 12), u.id);
  // Sign the account out everywhere (anyone who had the old password loses access).
  try { db.prepare("DELETE FROM sessions WHERE json_extract(data,'$.userId')=?").run(u.id); } catch (e) { /* ignore */ }
  res.json({ ok: true, message: msg(req, 'pw_reset_ok') });
});
app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.put('/api/profile', auth, upload.single('photo'), (req, res) => {
  const u = req.user, b = req.body;
  let phone = u.phone, pv = u.phone_verified;
  if (clean(b.phone) && otp.normalizePhone(b.phone) !== u.phone) {
    const np = otp.normalizePhone(b.phone);
    if (!np) { discard(req.file); return res.status(400).json({ error: msg(req, 'phone_invalid') }); }
    if (!phoneVerified(req, np)) { discard(req.file); return res.status(400).json({ error: msg(req, 'phone_not_verified') }); }
    const other = db.prepare('SELECT id FROM users WHERE phone=? AND id!=?').get(np, u.id);
    if (other) { discard(req.file); return res.status(400).json({ error: msg(req, 'phone_taken') }); }
    phone = np; pv = 1; delete req.session.verifiedPhone;
  }
  const lat = num(b.lat), lng = num(b.lng), hasLoc = validCoord(lat, lng);
  const photo = photoOf(req);
  db.prepare('UPDATE users SET name=?,phone=?,phone_verified=?,city=?,village=?,photo=?,service=?,description=?,rate=?,lat=?,lng=? WHERE id=?').run(
    clean(b.name).slice(0, 80) || u.name, phone, pv, clean(b.city).slice(0, 80), clean(b.village).slice(0, 80), photo || u.photo,
    u.role === 'provider' ? (services.includes(clean(b.service)) ? clean(b.service) : u.service) : u.service, clean(b.description).slice(0, 600),
    u.role === 'provider' ? Math.max(0, Number(b.rate) || 0) : u.rate, hasLoc ? lat : (b.lat === '' && b.lng === '' ? null : u.lat), hasLoc ? lng : (b.lat === '' && b.lng === '' ? null : u.lng), u.id);
  const lang = String(req.headers['x-lang'] || '').startsWith('mr') ? 'mr' : 'en';
  if (u.role === 'provider') {
    const flag = (v, cur) => (v === undefined ? (cur == null ? 1 : cur) : (v === '1' || v === 'true' || v === 'on' ? 1 : 0));
    db.prepare('UPDATE users SET notify_email=?,notify_sms=?,lang=? WHERE id=?').run(flag(b.notifyEmail, u.notify_email), flag(b.notifySms, u.notify_sms), lang, u.id);
  } else db.prepare('UPDATE users SET lang=? WHERE id=?').run(lang, u.id);
  res.json({ user: userView(getMe(req), true) });
});

/* ------------------------------------------------------------------ provider verification (ID proof -> admin review) */
app.post('/api/provider/verification', auth, uploadDoc.single('doc'), (req, res) => {
  const u = req.user;
  if (u.role !== 'provider') { discard(req.file); return res.status(403).json({ error: msg(req, 'prov_only') }); }
  if (!req.file || !isRealImage(req.file)) { discard(req.file); return res.status(400).json({ error: msg(req, 'doc_needed') }); }
  if (u.ver_doc) fs.unlink(path.join(docDir, path.basename(u.ver_doc)), () => {});
  db.prepare("UPDATE users SET ver_doc=?,ver_status='pending' WHERE id=?").run(req.file.filename, u.id);
  res.json({ ok: true, message: msg(req, 'ver_sent'), verStatus: 'pending' });
});

/* ------------------------------------------------------------------ provider photo gallery (portfolio of past work) */
const galleryOf = id => db.prepare('SELECT id,filename,caption,created_at FROM gallery_photos WHERE provider_id=? ORDER BY id DESC').all(id)
  .map(g => ({ id: g.id, url: '/uploads/' + g.filename, caption: g.caption || '', created_at: g.created_at }));
const unlinkPhoto = filename => fs.unlink(path.join(uploadDir, path.basename(filename)), () => {});
app.get('/api/provider/gallery', auth, (req, res) => {
  if (req.user.role !== 'provider') return res.status(403).json({ error: msg(req, 'prov_only') });
  res.json({ photos: galleryOf(req.user.id), max: GALLERY_MAX });
});
app.post('/api/provider/gallery', auth, uploadGallery.array('photos', GALLERY_BATCH), (req, res) => {
  const files = req.files || [], u = req.user;
  const bye = (code, key) => { files.forEach(discard); return res.status(code).json({ error: msg(req, key) }); };
  if (u.role !== 'provider') return bye(403, 'prov_only');
  if (!files.length) return bye(400, 'gallery_none');
  if (limited('gal:' + u.id, 60, 3600e3)) { files.forEach(discard); return tooMany(req, res); }
  const good = files.filter(f => isRealImage(f)), bad = files.filter(f => !isRealImage(f));
  bad.forEach(discard);
  if (!good.length) return res.status(400).json({ error: msg(req, 'upload_img') });
  const have = db.prepare('SELECT COUNT(*) n FROM gallery_photos WHERE provider_id=?').get(u.id).n;
  if (have + good.length > GALLERY_MAX) return bye(400, 'gallery_full');
  const caption = clean(req.body.caption).slice(0, 120);
  const ins = db.prepare('INSERT INTO gallery_photos(provider_id,filename,caption) VALUES(?,?,?)');
  db.transaction(() => good.forEach(f => ins.run(u.id, f.filename, caption)))();
  res.json({ ok: true, message: msg(req, 'gallery_added'), photos: galleryOf(u.id), max: GALLERY_MAX });
});
app.put('/api/provider/gallery/:id', auth, (req, res) => {
  const g = db.prepare('SELECT id FROM gallery_photos WHERE id=? AND provider_id=?').get(Number(req.params.id), req.user.id);
  if (!g) return res.status(404).json({ error: msg(req, 'not_found') });
  db.prepare('UPDATE gallery_photos SET caption=? WHERE id=?').run(clean(req.body.caption).slice(0, 120), g.id);
  res.json({ ok: true, photos: galleryOf(req.user.id), max: GALLERY_MAX });
});
app.delete('/api/provider/gallery/:id', auth, (req, res) => {
  const g = db.prepare('SELECT id,filename FROM gallery_photos WHERE id=? AND provider_id=?').get(Number(req.params.id), req.user.id);
  if (!g) return res.status(404).json({ error: msg(req, 'not_found') });
  db.prepare('DELETE FROM gallery_photos WHERE id=?').run(g.id); unlinkPhoto(g.filename);
  res.json({ ok: true, photos: galleryOf(req.user.id), max: GALLERY_MAX });
});

/* ------------------------------------------------------------------ provider search (GPS distance, text, map) */
const ratingSql = `(SELECT ROUND(AVG(rating),1) FROM reviews WHERE provider_id=u.id) rating,(SELECT COUNT(*) FROM reviews WHERE provider_id=u.id) review_count`;
app.get('/api/providers', (req, res) => {
  expirePremiums();
  const q = clean(req.query.q), city = clean(req.query.city), village = clean(req.query.village), sort = clean(req.query.sort);
  const lat = num(req.query.lat), lng = num(req.query.lng), radius = Math.min(Math.max(Number(req.query.radius) || 0, 0), 500);
  const here = validCoord(lat, lng);
  let sql = `SELECT u.*,${ratingSql} FROM users u WHERE role='provider' AND suspended=0`; const a = [];
  if (q) { sql += ' AND (service LIKE ? OR name LIKE ? OR description LIKE ?)'; a.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (city) { sql += ' AND city LIKE ?'; a.push(`%${city}%`); }
  if (village) { sql += ' AND village LIKE ?'; a.push(`%${village}%`); }
  let rows = db.prepare(sql).all(...a).map(u => {
    const d = here && u.lat != null && u.lng != null ? haversine(lat, lng, u.lat, u.lng) : null;
    return { ...userView(u), rating: u.rating || 0, reviewCount: u.review_count || 0, distanceKm: d == null ? null : Math.round(d * 10) / 10 };
  });
  // Work-photo previews (first 3) and total count for each card, in one query.
  if (rows.length) {
    const ids = rows.map(r => r.id), g = {};
    db.prepare(`SELECT id,provider_id,filename,(SELECT COUNT(*) FROM gallery_photos x WHERE x.provider_id=gp.provider_id) total FROM gallery_photos gp WHERE provider_id IN (${ids.map(() => '?').join(',')}) ORDER BY id DESC`).all(...ids)
      .forEach(x => { const e = g[x.provider_id] || (g[x.provider_id] = { n: x.total, p: [] }); if (e.p.length < 3) e.p.push('/uploads/' + x.filename); });
    rows.forEach(r => { r.galleryCount = g[r.id] ? g[r.id].n : 0; r.galleryPreview = g[r.id] ? g[r.id].p : []; });
  }
  if (here && radius) rows = rows.filter(r => r.distanceKm != null && r.distanceKm <= radius);
  const prem = r => (r.plan === 'premium' ? 0 : 1);
  const byDist = (x, y) => (x.distanceKm ?? 1e9) - (y.distanceKm ?? 1e9);
  rows.sort((x, y) => {
    if (sort === 'rating') return y.rating - x.rating || y.reviewCount - x.reviewCount;
    if (sort === 'distance' && here) return byDist(x, y);
    return prem(x) - prem(y) || (here ? byDist(x, y) : y.id - x.id);
  });
  res.json(rows.slice(0, 200));
});
app.get('/api/providers/:id', (req, res) => {
  const u = db.prepare(`SELECT u.*,${ratingSql} FROM users u WHERE id=? AND role='provider' AND suspended=0`).get(Number(req.params.id));
  if (!u) return res.status(404).json({ error: msg(req, 'provider_nf') });
  const reviews = db.prepare('SELECT r.id,r.rating,r.comment,r.created_at,c.name customer_name FROM reviews r JOIN users c ON c.id=r.customer_id WHERE provider_id=? ORDER BY r.id DESC LIMIT 100').all(u.id);
  res.json({ provider: { ...userView(u), rating: u.rating || 0, reviewCount: u.review_count || 0 }, reviews, gallery: galleryOf(u.id) });
});

/* ------------------------------------------------------------------ chat (REST + WebSocket push) */
app.post('/api/messages', auth, (req, res) => {
  const receiver = Number(req.body.receiverId), body = clean(req.body.body).slice(0, 2000);
  if (!receiver || !body || receiver === req.user.id) return res.status(400).json({ error: msg(req, 'msg_invalid') });
  if (limited('msg:' + req.user.id, 40, 60e3)) return tooMany(req, res);
  const rcv = db.prepare('SELECT id FROM users WHERE id=? AND suspended=0').get(receiver);
  if (!rcv) return res.status(404).json({ error: msg(req, 'user_nf') });
  const r = db.prepare('INSERT INTO messages(sender_id,receiver_id,body) VALUES(?,?,?)').run(req.user.id, receiver, body);
  const m = { ...db.prepare('SELECT * FROM messages WHERE id=?').get(r.lastInsertRowid), sender_name: req.user.name };
  push(receiver, { type: 'message', message: m });
  push(req.user.id, { type: 'message', message: m });
  res.json(m);
});
app.get('/api/messages/:id', auth, (req, res) => {
  const other = Number(req.params.id), me = req.user.id;
  const rows = db.prepare(`SELECT m.*,u.name sender_name FROM messages m JOIN users u ON u.id=m.sender_id WHERE (sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?) ORDER BY m.id DESC LIMIT 300`).all(me, other, other, me).reverse();
  const n = db.prepare("UPDATE messages SET read_at=CURRENT_TIMESTAMP WHERE sender_id=? AND receiver_id=? AND read_at IS NULL").run(other, me).changes;
  if (n) push(other, { type: 'read', by: me });
  res.json(rows);
});
app.get('/api/conversations', auth, (req, res) => {
  const me = req.user.id;
  res.json(db.prepare(`SELECT u.id,u.name,u.photo,u.role,m.body last_body,m.created_at last_at,m.sender_id last_sender,
    (SELECT COUNT(*) FROM messages x WHERE x.sender_id=u.id AND x.receiver_id=? AND x.read_at IS NULL) unread
    FROM users u JOIN messages m ON m.id=(SELECT MAX(id) FROM messages WHERE (sender_id=u.id AND receiver_id=?) OR (sender_id=? AND receiver_id=u.id))
    WHERE u.id!=? ORDER BY m.id DESC LIMIT 100`).all(me, me, me, me));
});
app.get('/api/unread', auth, (req, res) => res.json({ unread: db.prepare('SELECT COUNT(*) n FROM messages WHERE receiver_id=? AND read_at IS NULL').get(req.user.id).n }));

/* ------------------------------------------------------------------ bookings */
app.post('/api/bookings', auth, (req, res) => {
  const u = req.user, provider = Number(req.body.providerId), date = clean(req.body.date);
  if (u.role !== 'customer') return res.status(403).json({ error: msg(req, 'cust_only') });
  const p = db.prepare("SELECT id,name FROM users WHERE id=? AND role='provider' AND suspended=0").get(provider);
  if (!p) return res.status(404).json({ error: msg(req, 'provider_nf') });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < new Date(Date.now() - 864e5).toISOString().slice(0, 10)) return res.status(400).json({ error: msg(req, 'book_date') });
  const time = /^\d{2}:\d{2}$/.test(clean(req.body.time)) ? clean(req.body.time) : null;
  if (db.prepare("SELECT id FROM bookings WHERE customer_id=? AND provider_id=? AND status='pending'").get(u.id, provider)) return res.status(400).json({ error: msg(req, 'book_dup') });
  if (limited('book:' + u.id, 15, 3600e3)) return tooMany(req, res);
  const r = db.prepare('INSERT INTO bookings(customer_id,provider_id,service_date,service_time,address,details,updated_at) VALUES(?,?,?,?,?,?,CURRENT_TIMESTAMP)')
    .run(u.id, provider, date, time, clean(req.body.address).slice(0, 300), clean(req.body.details).slice(0, 1000));
  push(provider, { type: 'booking', id: r.lastInsertRowid, status: 'pending', from: u.name });
  // Email/SMS alert so the provider hears about it even when offline (fire-and-forget; never blocks or fails the booking).
  const pr = db.prepare('SELECT id,name,email,phone,notify_email,notify_sms,lang FROM users WHERE id=?').get(provider);
  notify.notifyNewBooking({ ...pr, notify_email: pr.notify_email == null ? 1 : pr.notify_email, notify_sms: pr.notify_sms == null ? 1 : pr.notify_sms },
    { customer: u.name, date, time, address: clean(req.body.address).slice(0, 300), details: clean(req.body.details).slice(0, 300) }).catch(e => console.warn('Booking alert error:', e.message));
  res.json({ id: r.lastInsertRowid, message: msg(req, 'book_sent') });
});
app.get('/api/bookings', auth, (req, res) => {
  const u = req.user;
  const rows = u.role === 'provider'
    ? db.prepare(`SELECT b.*,c.name customer_name,c.phone customer_phone,c.city customer_city FROM bookings b JOIN users c ON c.id=b.customer_id WHERE provider_id=? ORDER BY b.id DESC LIMIT 200`).all(u.id)
    : db.prepare(`SELECT b.*,p.name provider_name,p.phone provider_phone,p.service provider_service,(SELECT 1 FROM reviews r WHERE r.customer_id=b.customer_id AND r.provider_id=b.provider_id) reviewed FROM bookings b JOIN users p ON p.id=b.provider_id WHERE customer_id=? ORDER BY b.id DESC LIMIT 200`).all(u.id);
  res.json(rows);
});
const MOVES = { provider: { pending: ['accepted', 'declined'], accepted: ['completed', 'cancelled'] }, customer: { pending: ['cancelled'], accepted: ['cancelled'] } };
app.patch('/api/bookings/:id', auth, (req, res) => {
  const u = req.user, b = db.prepare('SELECT * FROM bookings WHERE id=?').get(Number(req.params.id));
  const mine = b && (u.role === 'provider' ? b.provider_id === u.id : b.customer_id === u.id);
  if (!mine) return res.status(404).json({ error: msg(req, 'not_found') });
  const status = clean(req.body.status);
  if (!['accepted', 'declined', 'completed', 'cancelled'].includes(status)) return res.status(400).json({ error: msg(req, 'book_status') });
  if (!(MOVES[u.role][b.status] || []).includes(status)) return res.status(400).json({ error: msg(req, 'book_transition') });
  db.prepare('UPDATE bookings SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status, b.id);
  push(u.role === 'provider' ? b.customer_id : b.provider_id, { type: 'booking', id: b.id, status, from: u.name });
  res.json({ ok: true, status });
});

/* ------------------------------------------------------------------ reviews (only after a completed booking) */
app.post('/api/reviews', auth, (req, res) => {
  const u = req.user, provider = Number(req.body.providerId), rating = Number(req.body.rating);
  if (u.role !== 'customer') return res.status(403).json({ error: msg(req, 'cust_only') });
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: msg(req, 'rating_range') });
  if (!db.prepare("SELECT id FROM users WHERE id=? AND role='provider'").get(provider)) return res.status(404).json({ error: msg(req, 'provider_nf') });
  if (!db.prepare("SELECT id FROM bookings WHERE customer_id=? AND provider_id=? AND status='completed'").get(u.id, provider)) return res.status(403).json({ error: msg(req, 'review_need_booking') });
  db.prepare(`INSERT INTO reviews(customer_id,provider_id,rating,comment) VALUES(?,?,?,?)
    ON CONFLICT(customer_id,provider_id) DO UPDATE SET rating=excluded.rating,comment=excluded.comment,created_at=CURRENT_TIMESTAMP`)
    .run(u.id, provider, rating, clean(req.body.comment).slice(0, 600));
  res.json({ ok: true, message: msg(req, 'review_saved') });
});

/* ------------------------------------------------------------------ favourites + premium */
app.post('/api/favorites/:id', auth, (req, res) => {
  const u = req.user, id = Number(req.params.id);
  if (u.role !== 'customer') return res.status(403).json({ error: msg(req, 'cust_only') });
  if (!db.prepare("SELECT id FROM users WHERE id=? AND role='provider'").get(id)) return res.status(404).json({ error: msg(req, 'provider_nf') });
  const has = db.prepare('SELECT 1 FROM favorites WHERE customer_id=? AND provider_id=?').get(u.id, id);
  if (has) db.prepare('DELETE FROM favorites WHERE customer_id=? AND provider_id=?').run(u.id, id);
  else db.prepare('INSERT INTO favorites(customer_id,provider_id) VALUES(?,?)').run(u.id, id);
  res.json({ saved: !has });
});
app.get('/api/favorites', auth, (req, res) => res.json(db.prepare('SELECT p.* FROM favorites f JOIN users p ON p.id=f.provider_id WHERE f.customer_id=? ORDER BY f.created_at DESC').all(req.user.id).map(u => userView(u))));
app.get('/api/payment-info', auth, (req, res) => {
  const amount = plans.premium.price;
  const link = ADMIN_UPI_ID ? 'upi://pay?' + new URLSearchParams({ pa: ADMIN_UPI_ID, pn: ADMIN_UPI_NAME, am: String(amount), cu: 'INR', tn: 'Premium plan' }).toString() : null;
  res.json({ configured: !!ADMIN_UPI_ID, upiId: ADMIN_UPI_ID, payeeName: ADMIN_UPI_NAME, amount, upiLink: link });
});
app.post('/api/premium/request', auth, uploadDoc.single('screenshot'), (req, res) => {
  const u = req.user, bye = (code, key) => { discard(req.file); return res.status(code).json({ error: msg(req, key) }); };
  if (u.role !== 'provider') return bye(403, 'prov_only');
  // Renewal is allowed once 7 days or fewer remain (or after expiry); the new 30 days are added on top of the remaining time.
  if (u.plan === 'premium' && (!u.premium_until || Date.parse(u.premium_until) - Date.now() > 7 * 864e5)) return bye(400, 'premium_has');
  if (!ADMIN_UPI_ID) return bye(503, 'pay_not_set');
  const utr = clean(req.body.utr).replace(/\s+/g, '');
  if (!/^\d{12}$/.test(utr)) return bye(400, 'pay_utr');                       // UPI reference numbers are 12 digits
  if (db.prepare("SELECT id FROM premium_requests WHERE utr=? AND status!='rejected'").get(utr)) return bye(409, 'pay_utr_used');
  if (db.prepare("SELECT id FROM premium_requests WHERE provider_id=? AND status='pending'").get(u.id)) return bye(409, 'pay_pending');
  const shot = req.file && isRealImage(req.file) ? req.file.filename : (discard(req.file), null);
  const r = db.prepare('INSERT INTO premium_requests(provider_id,plan,utr,amount,screenshot) VALUES(?,?,?,?,?)').run(u.id, 'premium', utr, plans.premium.price, shot);
  res.json({ requestId: r.lastInsertRowid, message: msg(req, 'premium_sent') });
});
app.get('/api/premium/mine', auth, (req, res) => res.json(db.prepare('SELECT id,status,utr,amount,created_at FROM premium_requests WHERE provider_id=? ORDER BY id DESC LIMIT 5').all(req.user.id)));

/* ------------------------------------------------------------------ admin */
const sameHash = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
app.post('/api/admin/login', (req, res) => {
  if (limited('admin:' + ip(req), 8, 15 * 60e3)) return tooMany(req, res);
  if (!ADMIN_PASSWORD || !sameHash(req.body.password || '', ADMIN_PASSWORD)) return res.status(401).json({ error: msg(req, 'admin_bad') });
  req.session.isAdmin = true; res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => { req.session.isAdmin = false; res.json({ ok: true }); });
// Match the exact id (not a prefix such as 5 vs 50) in the stored session JSON.
const killSessions = id => db.prepare('DELETE FROM sessions WHERE data LIKE ? OR data LIKE ?').run(`%"userId":${id},%`, `%"userId":${id}}%`);
const count = (sql) => db.prepare(sql).get().n;
app.get('/api/admin/stats', admin, (req, res) => res.json({
  users: count('SELECT COUNT(*) n FROM users'), providers: count("SELECT COUNT(*) n FROM users WHERE role='provider'"), customers: count("SELECT COUNT(*) n FROM users WHERE role='customer'"),
  verifiedProviders: count("SELECT COUNT(*) n FROM users WHERE role='provider' AND verified=1"), pendingVerifications: count("SELECT COUNT(*) n FROM users WHERE ver_status='pending'"),
  bookings: count('SELECT COUNT(*) n FROM bookings'), pendingBookings: count("SELECT COUNT(*) n FROM bookings WHERE status='pending'"), completedBookings: count("SELECT COUNT(*) n FROM bookings WHERE status='completed'"),
  reviews: count('SELECT COUNT(*) n FROM reviews'), messages: count('SELECT COUNT(*) n FROM messages'), pendingPremium: count("SELECT COUNT(*) n FROM premium_requests WHERE status='pending'"),
  suspended: count('SELECT COUNT(*) n FROM users WHERE suspended=1'), onlineNow: sockets.size
}));
app.get('/api/admin/users', admin, (req, res) => res.json(db.prepare('SELECT id,name,email,role,phone,phone_verified,city,service,plan,premium_until,verified,ver_status,suspended,created_at FROM users ORDER BY id DESC LIMIT 300').all()));
app.post('/api/admin/users/:id/suspend', admin, (req, res) => {
  db.prepare('UPDATE users SET suspended=CASE suspended WHEN 1 THEN 0 ELSE 1 END WHERE id=?').run(Number(req.params.id));
  killSessions(Number(req.params.id));
  const set = sockets.get(Number(req.params.id)); if (set) for (const ws of set) ws.close();
  res.json({ ok: true });
});
app.delete('/api/admin/users/:id', admin, (req, res) => {
  const id = Number(req.params.id), u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) return res.status(404).json({ error: msg(req, 'user_nf') });
  const galleryFiles = db.prepare('SELECT filename FROM gallery_photos WHERE provider_id=?').all(id).map(x => x.filename);
  db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE sender_id=? OR receiver_id=?').run(id, id);
    db.prepare('DELETE FROM bookings WHERE customer_id=? OR provider_id=?').run(id, id);
    db.prepare('DELETE FROM reviews WHERE customer_id=? OR provider_id=?').run(id, id);
    db.prepare('DELETE FROM favorites WHERE customer_id=? OR provider_id=?').run(id, id);
    db.prepare('DELETE FROM premium_requests WHERE provider_id=?').run(id);
    db.prepare('DELETE FROM gallery_photos WHERE provider_id=?').run(id);
    db.prepare('DELETE FROM users WHERE id=?').run(id);
  })();
  galleryFiles.forEach(unlinkPhoto);
  killSessions(id);
  if (u.ver_doc) fs.unlink(path.join(docDir, path.basename(u.ver_doc)), () => {});
  const set = sockets.get(id); if (set) for (const ws of set) ws.close();
  res.json({ ok: true });
});
app.get('/api/admin/verifications', admin, (req, res) => res.json(db.prepare("SELECT id,name,email,phone,phone_verified,city,service,ver_status,verified,ver_doc IS NOT NULL has_doc FROM users WHERE role='provider' AND ver_status IN ('pending','rejected','approved') ORDER BY CASE ver_status WHEN 'pending' THEN 0 ELSE 1 END,id DESC LIMIT 200").all()));
app.get('/api/admin/doc/:id', admin, (req, res) => {
  const u = db.prepare('SELECT ver_doc FROM users WHERE id=?').get(Number(req.params.id));
  if (!u || !u.ver_doc) return res.status(404).json({ error: msg(req, 'not_found') });
  res.sendFile(path.join(docDir, path.basename(u.ver_doc)));
});
app.post('/api/admin/verify/:id', admin, (req, res) => {
  const id = Number(req.params.id), action = clean(req.body.action) || 'toggle';
  const u = db.prepare("SELECT * FROM users WHERE id=? AND role='provider'").get(id);
  if (!u) return res.status(404).json({ error: msg(req, 'provider_nf') });
  const approve = action === 'approve' || (action === 'toggle' && !u.verified);
  db.prepare('UPDATE users SET verified=?,ver_status=? WHERE id=?').run(approve ? 1 : 0, approve ? 'approved' : (action === 'reject' ? 'rejected' : 'none'), id);
  push(id, { type: 'verification', status: approve ? 'approved' : 'rejected' });
  res.json({ ok: true });
});
app.get('/api/admin/bookings', admin, (req, res) => res.json(db.prepare('SELECT b.id,b.status,b.service_date,b.service_time,b.created_at,c.name customer,p.name provider,p.service FROM bookings b JOIN users c ON c.id=b.customer_id JOIN users p ON p.id=b.provider_id ORDER BY b.id DESC LIMIT 200').all()));
app.get('/api/admin/reviews', admin, (req, res) => res.json(db.prepare('SELECT r.id,r.rating,r.comment,r.created_at,c.name customer,p.name provider FROM reviews r JOIN users c ON c.id=r.customer_id JOIN users p ON p.id=r.provider_id ORDER BY r.id DESC LIMIT 200').all()));
app.delete('/api/admin/reviews/:id', admin, (req, res) => { db.prepare('DELETE FROM reviews WHERE id=?').run(Number(req.params.id)); res.json({ ok: true }); });
app.get('/api/admin/gallery', admin, (req, res) => res.json(db.prepare('SELECT g.id,g.filename,g.caption,g.created_at,u.name provider FROM gallery_photos g JOIN users u ON u.id=g.provider_id ORDER BY g.id DESC LIMIT 120').all().map(x => ({ ...x, url: '/uploads/' + x.filename }))));
app.delete('/api/admin/gallery/:id', admin, (req, res) => {
  const g = db.prepare('SELECT id,filename FROM gallery_photos WHERE id=?').get(Number(req.params.id));
  if (!g) return res.status(404).json({ error: msg(req, 'not_found') });
  db.prepare('DELETE FROM gallery_photos WHERE id=?').run(g.id); unlinkPhoto(g.filename);
  res.json({ ok: true });
});
app.get('/api/admin/premium', admin, (req, res) => res.json(db.prepare('SELECT pr.id,pr.provider_id,pr.status,pr.utr,pr.amount,pr.created_at,pr.screenshot IS NOT NULL has_shot,u.name,u.email,u.phone,u.city FROM premium_requests pr JOIN users u ON u.id=pr.provider_id ORDER BY CASE pr.status WHEN \'pending\' THEN 0 ELSE 1 END,pr.id DESC LIMIT 200').all()));
app.get('/api/admin/premium/:id/shot', admin, (req, res) => {
  const r = db.prepare('SELECT screenshot FROM premium_requests WHERE id=?').get(Number(req.params.id));
  if (!r || !r.screenshot) return res.status(404).json({ error: msg(req, 'not_found') });
  res.sendFile(path.join(docDir, path.basename(r.screenshot)));
});
app.post('/api/admin/premium/:id', admin, (req, res) => {
  const r = db.prepare('SELECT * FROM premium_requests WHERE id=?').get(Number(req.params.id));
  if (!r) return res.status(404).json({ error: msg(req, 'not_found') });
  const action = req.body.action;
  if (!['approve', 'reject'].includes(action)) return res.status(400).json({ error: msg(req, 'generic') });
  if (r.status !== 'pending') return res.status(409).json({ error: msg(req, 'pay_done') });
  const approve = action === 'approve';
  db.transaction(() => {
    db.prepare("UPDATE premium_requests SET status=?,updated_at=datetime('now') WHERE id=?").run(approve ? 'approved' : 'rejected', r.id);
    if (approve) {
      const cur = db.prepare('SELECT plan,premium_until FROM users WHERE id=?').get(r.provider_id);
      const base = cur && cur.plan === 'premium' && cur.premium_until ? Math.max(Date.now(), Date.parse(cur.premium_until)) : Date.now();
      db.prepare("UPDATE users SET plan='premium',premium_until=?,premium_reminded=NULL WHERE id=?").run(new Date(base + PREMIUM_DAYS * 864e5).toISOString(), r.provider_id);
    }
  })();
  push(r.provider_id, { type: 'premium', status: approve ? 'approved' : 'rejected' });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ static + errors */
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: PROD ? '1h' : 0 }));
app.get('/api/*', (req, res) => res.status(404).json({ error: msg(req, 'not_found') }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: msg(req, 'upload_big') });
  if (err && (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE')) return res.status(400).json({ error: msg(req, 'gallery_full') });
  if (err && err.message === 'upload_img') return res.status(400).json({ error: msg(req, 'upload_img') });
  console.error(err);
  res.status(500).json({ error: msg(req, 'generic') });
});

server.listen(PORT, () => {
  console.log(`Community Connect running on http://localhost:${PORT}`);
  const hasTw = !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM), hasF2 = !!process.env.FAST2SMS_API_KEY, has2F = !!process.env.TWOFACTOR_API_KEY;
  console.log('SMS provider: ' + (has2F ? '2Factor (+91) ' : '') + (hasF2 ? 'Fast2SMS (+91) ' : '') + (hasTw ? 'Twilio' : '') + (!has2F && !hasF2 && !hasTw ? 'NONE' : ''));
  if (!otp.configured()) console.warn('WARNING: no SMS provider configured (TWOFACTOR_API_KEY, FAST2SMS_API_KEY or TWILIO_*). Sign-up OTP will fail until one is set.');
});
