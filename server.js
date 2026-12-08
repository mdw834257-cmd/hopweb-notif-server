/**
 * HopWeb Notification Server
 * --------------------------
 * Admin / tools POST new messages here.
 * User apps poll GET /v1/pending and show local Android notifications.
 * No Firebase Cloud Messaging required.
 *
 * Env:
 *   PORT              default 3000
 *   HOPWEB_NOTIF_KEY  required for POST /v1/push (admin)
 *   MAX_ITEMS         max stored notifications (default 2000)
 */

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.HOPWEB_NOTIF_KEY || 'change-me-hopweb-notif-key';
const MAX_ITEMS = Math.max(100, parseInt(process.env.MAX_ITEMS || '2000', 10));
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'store.json');

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('store load failed', e.message);
  }
  return { notifications: [], registered: {} };
}

function saveStore(store) {
  try {
    const dir = path.dirname(DATA_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(store), 'utf8');
  } catch (e) {
    console.warn('store save failed', e.message);
  }
}

let store = loadStore();

function authAdmin(req, res, next) {
  const h = req.headers.authorization || '';
  const key = h.startsWith('Bearer ') ? h.slice(7).trim() : (req.headers['x-api-key'] || '');
  if (!key || key !== API_KEY) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  next();
}

function trimStore() {
  if (store.notifications.length > MAX_ITEMS) {
    store.notifications = store.notifications.slice(-MAX_ITEMS);
  }
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'hopweb-notif-server',
    items: store.notifications.length,
    registered: Object.keys(store.registered || {}).length,
    ts: Date.now()
  });
});

/** App registers its Firebase Auth uid so broadcasts can optionally target known users. */
app.post('/v1/register', (req, res) => {
  const uid = String((req.body && req.body.uid) || '').trim().slice(0, 128);
  if (!uid) return res.status(400).json({ ok: false, error: 'uid required' });
  store.registered = store.registered || {};
  store.registered[uid] = {
    at: Date.now(),
    label: String((req.body && req.body.deviceLabel) || '').slice(0, 80)
  };
  saveStore(store);
  res.json({ ok: true });
});

/**
 * Admin pushes a notification.
 * Body: { title, body, uids?: string[] | null, id?: string }
 * - uids omitted / null / empty  => broadcast (every polling user sees it)
 * - uids: ["uid1", ...]         => only those users
 */
app.post('/v1/push', authAdmin, (req, res) => {
  const title = String((req.body && req.body.title) || '').trim().slice(0, 120);
  const body = String((req.body && (req.body.body || req.body.message)) || '').trim().slice(0, 500);
  if (!title || !body) {
    return res.status(400).json({ ok: false, error: 'title and body required' });
  }
  let uids = req.body && req.body.uids;
  if (Array.isArray(uids)) {
    uids = uids.map((u) => String(u).slice(0, 128)).filter(Boolean).slice(0, 5000);
  } else {
    uids = null; // broadcast
  }
  const id = String((req.body && req.body.id) || crypto.randomBytes(12).toString('hex'));
  // Dedupe by id
  if (store.notifications.some((n) => n.id === id)) {
    return res.json({ ok: true, id, deduped: true });
  }
  const item = {
    id,
    title,
    body,
    uids, // null = all
    createdAt: Date.now()
  };
  store.notifications.push(item);
  trimStore();
  saveStore(store);
  res.json({ ok: true, id, createdAt: item.createdAt });
});

/**
 * App polls pending items for a uid after a timestamp/id.
 * Query: uid (required), after (ms epoch, optional), afterId (optional)
 */
/** User-app events (DM / follow post) — no admin key. Rate-limited lightly. */
const eventHits = new Map();
app.post('/v1/event', (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?';
  const now = Date.now();
  const hits = (eventHits.get(ip) || []).filter((t) => now - t < 60000);
  if (hits.length >= 30) return res.status(429).json({ ok: false, error: 'rate limit' });
  hits.push(now); eventHits.set(ip, hits);

  const title = String((req.body && req.body.title) || '').trim().slice(0, 120);
  const body = String((req.body && (req.body.body || req.body.message)) || '').trim().slice(0, 500);
  let uids = req.body && req.body.uids;
  if (!Array.isArray(uids)) uids = req.body && req.body.toUid ? [req.body.toUid] : [];
  uids = uids.map((u) => String(u).slice(0, 128)).filter(Boolean).slice(0, 50);
  if (!title || !body || !uids.length) {
    return res.status(400).json({ ok: false, error: 'title, body, uids/toUid required' });
  }
  const id = String((req.body && req.body.id) || require('crypto').randomBytes(10).toString('hex'));
  if (store.notifications.some((n) => n.id === id)) {
    return res.json({ ok: true, id, deduped: true });
  }
  store.notifications.push({ id, title, body, uids, createdAt: Date.now() });
  trimStore();
  saveStore(store);
  res.json({ ok: true, id });
});

app.get('/v1/pending, (req, res) => {
  const uid = String(req.query.uid || '').trim().slice(0, 128);
  if (!uid) return res.status(400).json({ ok: false, error: 'uid required' });
  const after = parseInt(req.query.after || '0', 10) || 0;
  const afterId = String(req.query.afterId || '');

  const items = (store.notifications || []).filter((n) => {
    if (n.createdAt <= after) return false;
    if (afterId && n.id === afterId) return false;
    if (n.uids == null) return true; // broadcast
    return Array.isArray(n.uids) && n.uids.indexOf(uid) >= 0;
  }).slice(-50).map((n) => ({
    id: n.id,
    title: n.title,
    body: n.body,
    createdAt: n.createdAt
  }));

  res.json({ ok: true, items });
});

app.listen(PORT, () => {
  console.log('hopweb-notif-server on :' + PORT);
  if (API_KEY === 'change-me-hopweb-notif-key') {
    console.warn('WARNING: set HOPWEB_NOTIF_KEY env var before production');
  }
});
