/**
 * HopWeb Notification Server + optional FCM push
 *
 * Env:
 *   PORT
 *   HOPWEB_NOTIF_KEY          — admin Bearer for /v1/push
 *   FIREBASE_SERVICE_ACCOUNT_JSON — full service-account JSON string (enables FCM)
 *   MAX_ITEMS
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

/* ---------- optional Firebase Admin (FCM) ---------- */
let fcmReady = false;
let admin = null;
try {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw && String(raw).trim().length > 20) {
    admin = require('firebase-admin');
    const cred = JSON.parse(raw);
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(cred) });
    }
    fcmReady = true;
    console.log('FCM: firebase-admin ready');
  } else {
    console.warn('FCM: FIREBASE_SERVICE_ACCOUNT_JSON not set — poll-only mode');
  }
} catch (e) {
  console.warn('FCM init failed:', e.message);
  fcmReady = false;
}

async function sendFcmToUids(uids, title, body, id) {
  if (!fcmReady || !admin) return { sent: 0, skipped: true };
  const tokens = [];
  const reg = store.registered || {};
  if (!uids) {
    Object.keys(reg).forEach((u) => {
      if (reg[u] && reg[u].fcmToken) tokens.push(reg[u].fcmToken);
    });
  } else {
    uids.forEach((u) => {
      if (reg[u] && reg[u].fcmToken) tokens.push(reg[u].fcmToken);
    });
  }
  const unique = [...new Set(tokens)].filter(Boolean).slice(0, 500);
  if (!unique.length) return { sent: 0, reason: 'no tokens' };

  try {
    const res = await admin.messaging().sendEachForMulticast({
      tokens: unique,
      notification: { title: title, body: body },
      data: {
        title: String(title || ''),
        body: String(body || ''),
        id: String(id || '')
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'hopweb_messages',
          sound: 'default',
          defaultVibrateTimings: true
        }
      }
    });
    console.log('FCM sent', res.successCount, 'fail', res.failureCount);
    return { sent: res.successCount, fail: res.failureCount };
  } catch (e) {
    console.warn('FCM send error', e.message);
    return { sent: 0, error: e.message };
  }
}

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
    fcm: fcmReady,
    items: store.notifications.length,
    registered: Object.keys(store.registered || {}).length,
    ts: Date.now()
  });
});

app.post('/v1/register', (req, res) => {
  const uid = String((req.body && req.body.uid) || '').trim().slice(0, 128);
  if (!uid) return res.status(400).json({ ok: false, error: 'uid required' });
  store.registered = store.registered || {};
  const prev = store.registered[uid] || {};
  const fcmToken = String((req.body && req.body.fcmToken) || prev.fcmToken || '').trim();
  store.registered[uid] = {
    at: Date.now(),
    label: String((req.body && req.body.deviceLabel) || prev.label || '').slice(0, 80),
    fcmToken: fcmToken.slice(0, 4096)
  };
  saveStore(store);
  res.json({ ok: true, fcm: !!fcmToken });
});

app.post('/v1/push', authAdmin, async (req, res) => {
  const title = String((req.body && req.body.title) || '').trim().slice(0, 120);
  const body = String((req.body && (req.body.body || req.body.message)) || '').trim().slice(0, 500);
  if (!title || !body) {
    return res.status(400).json({ ok: false, error: 'title and body required' });
  }
  let uids = req.body && req.body.uids;
  if (Array.isArray(uids)) {
    uids = uids.map((u) => String(u).slice(0, 128)).filter(Boolean).slice(0, 5000);
  } else {
    uids = null;
  }
  const id = String((req.body && req.body.id) || crypto.randomBytes(12).toString('hex'));
  if (!store.notifications.some((n) => n.id === id)) {
    store.notifications.push({ id, title, body, uids, createdAt: Date.now() });
    trimStore();
    saveStore(store);
  }
  const fcm = await sendFcmToUids(uids, title, body, id);
  res.json({ ok: true, id, fcm });
});

const eventHits = new Map();
app.post('/v1/event', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?';
  const now = Date.now();
  const hits = (eventHits.get(ip) || []).filter((t) => now - t < 60000);
  if (hits.length >= 30) return res.status(429).json({ ok: false, error: 'rate limit' });
  hits.push(now);
  eventHits.set(ip, hits);

  const title = String((req.body && req.body.title) || '').trim().slice(0, 120);
  const body = String((req.body && (req.body.body || req.body.message)) || '').trim().slice(0, 500);
  let uids = req.body && req.body.uids;
  if (!Array.isArray(uids)) {
    uids = req.body && req.body.toUid ? [req.body.toUid] : [];
  }
  uids = uids.map((u) => String(u).slice(0, 128)).filter(Boolean).slice(0, 50);
  if (!title || !body || !uids.length) {
    return res.status(400).json({ ok: false, error: 'title, body, uids/toUid required' });
  }
  const id = String((req.body && req.body.id) || crypto.randomBytes(10).toString('hex'));
  if (!store.notifications.some((n) => n.id === id)) {
    store.notifications.push({ id, title, body, uids, createdAt: Date.now() });
    trimStore();
    saveStore(store);
  }
  const fcm = await sendFcmToUids(uids, title, body, id);
  res.json({ ok: true, id, fcm });
});

app.get('/v1/pending', (req, res) => {
  const uid = String(req.query.uid || '').trim().slice(0, 128);
  if (!uid) return res.status(400).json({ ok: false, error: 'uid required' });
  const after = parseInt(req.query.after || '0', 10) || 0;
  const afterId = String(req.query.afterId || '');

  const items = (store.notifications || []).filter((n) => {
    if (n.createdAt <= after) return false;
    if (afterId && n.id === afterId) return false;
    if (n.uids == null) return true;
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
  console.log('hopweb-notif-server on :' + PORT, 'fcm=' + fcmReady);
  if (API_KEY === 'change-me-hopweb-notif-key') {
    console.warn('WARNING: set HOPWEB_NOTIF_KEY env var before production');
  }
});
