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
  return { notifications: [], registered: {}, ai: {}, aiUsage: {} };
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
    ai: !!(getAiConfig().geminiKey || getAiConfig().groqKey || getAiConfig().openrouterKey),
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


/* ---------- AI (keys: memory + Firestore permanent + env fallback) ---------- */
/* Render free disk is wiped on sleep/redeploy — keys in store.json alone vanish.
   We persist to Firestore system_config/ai_settings when FIREBASE_SERVICE_ACCOUNT_JSON is set. */

let _aiFsLoaded = false;
let _aiFsLoading = null;

async function loadAiFromFirestore() {
  if (!fcmReady || !admin) return false;
  try {
    const snap = await admin.firestore().collection('system_config').doc('ai_settings').get();
    if (!snap.exists) return false;
    const d = snap.data() || {};
    if (!store.ai) store.ai = {};
    if (typeof d.enabled === 'boolean') store.ai.enabled = d.enabled;
    if (d.preferred) store.ai.preferred = String(d.preferred);
    if (d.dailyLimit != null) store.ai.dailyLimit = parseInt(d.dailyLimit, 10) || 5;
    if (typeof d.geminiKey === 'string' && d.geminiKey) store.ai.geminiKey = d.geminiKey;
    if (typeof d.groqKey === 'string' && d.groqKey) store.ai.groqKey = d.groqKey;
    if (typeof d.openrouterKey === 'string' && d.openrouterKey) store.ai.openrouterKey = d.openrouterKey;
    saveStore(store);
    _aiFsLoaded = true;
    console.log('AI: loaded keys from Firestore system_config/ai_settings');
    return true;
  } catch (e) {
    console.warn('AI Firestore load failed:', e.message);
    return false;
  }
}

async function saveAiToFirestore() {
  if (!fcmReady || !admin) return false;
  try {
    const a = store.ai || {};
    await admin.firestore().collection('system_config').doc('ai_settings').set({
      enabled: a.enabled !== false,
      preferred: a.preferred || 'auto',
      dailyLimit: a.dailyLimit || 5,
      geminiKey: a.geminiKey || '',
      groqKey: a.groqKey || '',
      openrouterKey: a.openrouterKey || '',
      updatedAt: Date.now()
    }, { merge: true });
    console.log('AI: saved keys to Firestore');
    return true;
  } catch (e) {
    console.warn('AI Firestore save failed:', e.message);
    return false;
  }
}

async function ensureAiLoaded() {
  if (_aiFsLoaded) return;
  if (!fcmReady || !admin) return;
  if (_aiFsLoading) return _aiFsLoading;
  _aiFsLoading = loadAiFromFirestore().finally(() => { _aiFsLoading = null; });
  return _aiFsLoading;
}

// boot load
setTimeout(() => { ensureAiLoaded().catch(() => {}); }, 1500);

function getAiConfig() {
  if (!store.ai) store.ai = {};
  const env = {
    geminiKey: process.env.GEMINI_API_KEY || '',
    groqKey: process.env.GROQ_API_KEY || '',
    openrouterKey: process.env.OPENROUTER_API_KEY || ''
  };
  const a = store.ai;
  return {
    enabled: a.enabled !== false,
    preferred: a.preferred || 'auto',
    dailyLimit: Math.min(50, Math.max(1, parseInt(a.dailyLimit || '5', 10) || 5)),
    geminiKey: (a.geminiKey || env.geminiKey || '').trim(),
    groqKey: (a.groqKey || env.groqKey || '').trim(),
    openrouterKey: (a.openrouterKey || env.openrouterKey || '').trim()
  };
}

function maskKey(k) {
  if (!k || k.length < 8) return k ? 'set' : '';
  return k.slice(0, 4) + '…' + k.slice(-4);
}

function usageKey(uid) {
  const day = new Date().toISOString().slice(0, 10);
  return day + ':' + uid;
}

async function callGemini(key, prompt) {
  // Dec 2026: gemini-2.0-flash removed; use 3.8-flash first
  const models = ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-flash-latest', 'gemini-pro-latest'];
  let lastErr = 'Gemini failed';
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(key);
        const body = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 3072 }
        };
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const j = await r.json();
        if (!r.ok) {
          lastErr = (j.error && j.error.message) || ('Gemini HTTP ' + r.status);
          // high demand → short wait + retry same model once
          if (/high demand|resource exhausted|429|quota/i.test(lastErr) && attempt === 0) {
            await new Promise((res) => setTimeout(res, 1500));
            continue;
          }
          break; // try next model
        }
        const text = (((j.candidates || [])[0] || {}).content || {}).parts;
        const out = (text || []).map((p) => p.text || '').join('');
        if (!out) { lastErr = 'Gemini empty'; break; }
        return { provider: 'gemini', text: out, model: model };
      } catch (e) {
        lastErr = e.message || String(e);
        break;
      }
    }
  }
  throw new Error(lastErr);
}

const AI_COOLDOWN_MS = 45000;
function aiProviderOk(name) {
  if (!global.__aiCooldown) global.__aiCooldown = {};
  const until = global.__aiCooldown[name] || 0;
  return Date.now() >= until;
}
function aiProviderFail(name) {
  if (!global.__aiCooldown) global.__aiCooldown = {};
  global.__aiCooldown[name] = Date.now() + AI_COOLDOWN_MS;
}
async function callGroq(key, prompt) {
  // Dec 2026: llama-3.1-8b / 3.3-70b / gemma2 decommissioned.
  // Current production IDs (Groq docs): openai/gpt-oss-20b, openai/gpt-oss-120b, qwen/qwen3.8-27b
  let models = [
    'openai/gpt-oss-20b',
    'openai/gpt-oss-120b',
    'qwen/qwen3.8-27b',
    'allam-2-7b'
  ];
  // Prefer live list from Groq if available
  try {
    const lr = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: 'Bearer ' + key }
    });
    const lj = await lr.json();
    if (lr.ok && Array.isArray(lj.data)) {
      const live = lj.data.map((m) => m.id).filter(Boolean);
      const chatLike = live.filter((id) =>
        /gpt-oss|qwen|llama|allam|scout|maverick|minimax|muse/i.test(id) &&
        !/whisper|tts|guard|prompt-guard|orpheus/i.test(id)
      );
      if (chatLike.length) {
        // Prefer known fast/small first
        chatLike.sort((a, b) => {
          const score = (n) => {
            let s = 0;
            if (/gpt-oss-20b/i.test(n)) s += 10;
            if (/gpt-oss-120b/i.test(n)) s += 6;
            if (/qwen3\.8/i.test(n)) s += 5;
            if (/8b|20b|7b/i.test(n)) s += 3;
            return s;
          };
          return score(b) - score(a);
        });
        models = chatLike.slice(0, 4);
      }
    }
  } catch (e) {}

  let lastErr = 'Groq failed';
  for (const model of models) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + key
        },
        body: JSON.stringify({
          model: model,
          temperature: 0.3,
          max_tokens: 3072,
          messages: [
            { role: 'system', content: 'You are HopWeb AI, coding partner inside a mobile HTML/JS app builder (HopWeb). Reply in the user language (Hindi or English mix ok). Casual chat: talk normally, NO code dump. Code only when user asks to build/fix/change or selects Build game / Generate. Prefer ONE complete mobile-first index.html with inline CSS/JS in a ```html fence. For multi-file use separate fences labeled with filenames (```html index.html, ```js game.js, ```css style.css). GAMES: canvas or DOM, requestAnimationFrame, touch controls, score + localStorage high score, Game Over + restart. Keep smooth on low-end phones. Optional CDNs only if asked (Phaser/Matter/Howler/Three via cdn.jsdelivr.net). Never invent HopWeb native APIs. Output runnable browser code only.' },
            { role: 'user', content: prompt }
          ]
        })
      });
      const j = await r.json();
      if (!r.ok) {
        lastErr = (j.error && j.error.message) || ('Groq HTTP ' + r.status);
        continue;
      }
      const out = (((j.choices || [])[0] || {}).message || {}).content || '';
      if (!out) { lastErr = 'Groq empty'; continue; }
      return { provider: 'groq', text: out, model: model };
    } catch (e) {
      lastErr = e.message || String(e);
    }
  }
  throw new Error(lastErr);
}

async function callOpenRouter(key, prompt) {
  const models = ['meta-llama/llama-3.1-8b-instruct:free', 'openrouter/auto'];
  let lastErr = 'OpenRouter failed';
  for (const model of models) {
    try {
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + key,
          'HTTP-Referer': 'https://hopweb.app',
          'X-Title': 'HopWeb'
        },
        body: JSON.stringify({
          model: model,
          temperature: 0.3,
          max_tokens: 3072,
          messages: [
            { role: 'system', content: 'You are HopWeb AI, coding partner inside a mobile HTML/JS app builder (HopWeb). Reply in the user language (Hindi or English mix ok). Casual chat: talk normally, NO code dump. Code only when user asks to build/fix/change or selects Build game / Generate. Prefer ONE complete mobile-first index.html with inline CSS/JS in a ```html fence. For multi-file use separate fences labeled with filenames (```html index.html, ```js game.js, ```css style.css). GAMES: canvas or DOM, requestAnimationFrame, touch controls, score + localStorage high score, Game Over + restart. Keep smooth on low-end phones. Optional CDNs only if asked (Phaser/Matter/Howler/Three via cdn.jsdelivr.net). Never invent HopWeb native APIs. Output runnable browser code only.' },
            { role: 'user', content: prompt }
          ]
        })
      });
      const j = await r.json();
      if (!r.ok) {
        lastErr = (j.error && j.error.message) || ('OpenRouter HTTP ' + r.status);
        continue;
      }
      const out = (((j.choices || [])[0] || {}).message || {}).content || '';
      if (!out) { lastErr = 'OpenRouter empty'; continue; }
      return { provider: 'openrouter', text: out, model: model };
    } catch (e) {
      lastErr = e.message || String(e);
    }
  }
  throw new Error(lastErr);
}

function buildSitePrompt(userPrompt, mode) {
  const m = mode || 'landing';
  let extra = '';
  if (m === 'game') {
    extra =
      'MODE=GAME: Build a playable mobile game in ONE index.html.\n' +
      'Use canvas or simple DOM, touch controls, score, localStorage best score, restart on game over.\n' +
      'Smooth on low-end phones. No heavy assets. Inline CSS/JS.\n';
  } else if (m === 'tool') {
    extra = 'MODE=TOOL: Build a useful single-page tool app (forms, lists, calculator-style). localStorage if useful.\n';
  }
  return (
    'Create ONE complete index.html (inline CSS+JS).\n' +
    'Mode: ' + m + '\n' +
    extra +
    'Request: ' + String(userPrompt || '').slice(0, 800) + '\n' +
    'Rules: mobile-first, modern UI, no markdown fences, start with <!DOCTYPE html>, keep focused and working.\n'
  );
}

function extractHtml(text) {
  let t = String(text || '').trim();
  const fence = t.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const i = t.search(/<!DOCTYPE html>|<html[\s>]/i);
  if (i >= 0) t = t.slice(i);
  if (!/<\/html>/i.test(t) && /<html/i.test(t)) t += '\n</html>';
  return t.slice(0, 120000);
}

app.get('/v1/ai/status', authAdmin, async (req, res) => {
  try { await ensureAiLoaded(); } catch (e) {}
  const c = getAiConfig();
  res.json({
    ok: true,
    enabled: c.enabled,
    preferred: c.preferred,
    dailyLimit: c.dailyLimit,
    gemini: !!c.geminiKey,
    groq: !!c.groqKey,
    openrouter: !!c.openrouterKey,
    geminiMasked: maskKey(c.geminiKey),
    groqMasked: maskKey(c.groqKey),
    openrouterMasked: maskKey(c.openrouterKey),
    persisted: !!(fcmReady && admin)
  });
});

app.post('/v1/ai/keys', authAdmin, async (req, res) => {
  try { await ensureAiLoaded(); } catch (e) {}
  if (!store.ai) store.ai = {};
  const b = req.body || {};
  if (typeof b.enabled === 'boolean') store.ai.enabled = b.enabled;
  if (b.preferred) store.ai.preferred = String(b.preferred).slice(0, 20);
  if (b.dailyLimit != null) store.ai.dailyLimit = Math.min(50, Math.max(1, parseInt(b.dailyLimit, 10) || 5));
  if (typeof b.geminiKey === 'string') store.ai.geminiKey = b.geminiKey.trim().slice(0, 300);
  if (typeof b.groqKey === 'string') store.ai.groqKey = b.groqKey.trim().slice(0, 300);
  if (typeof b.openrouterKey === 'string') store.ai.openrouterKey = b.openrouterKey.trim().slice(0, 300);
  saveStore(store);
  const fsOk = await saveAiToFirestore();
  const c = getAiConfig();
  res.json({
    ok: true,
    enabled: c.enabled,
    preferred: c.preferred,
    dailyLimit: c.dailyLimit,
    gemini: !!c.geminiKey,
    groq: !!c.groqKey,
    openrouter: !!c.openrouterKey,
    persisted: fsOk
  });
});

app.post('/v1/ai/generate', async (req, res) => {
  try {
    try { await ensureAiLoaded(); } catch (e) {}
    const c = getAiConfig();
    if (!c.enabled) return res.status(503).json({ ok: false, error: 'AI disabled by admin' });

    const uid = String((req.body && req.body.uid) || '').trim().slice(0, 128);
    const prompt = String((req.body && req.body.prompt) || '').trim().slice(0, 1000);
    const mode = String((req.body && req.body.mode) || 'landing').slice(0, 40);
    if (!uid || !prompt) return res.status(400).json({ ok: false, error: 'uid and prompt required' });

    if (!store.aiUsage) store.aiUsage = {};
    const uk = usageKey(uid);
    const used = store.aiUsage[uk] || 0;
    if (used >= c.dailyLimit) {
      return res.status(429).json({
        ok: false,
        error: 'Daily AI limit reached (' + c.dailyLimit + '). Try tomorrow or ask admin to raise limit.'
      });
    }

    const fullPrompt = buildSitePrompt(prompt, mode);
    let result = null;
    const order = [];
    if (c.preferred === 'gemini' && c.geminiKey) order.push('gemini');
    else if (c.preferred === 'groq' && c.groqKey) order.push('groq');
    else if (c.preferred === 'openrouter' && c.openrouterKey) order.push('openrouter');
    ['groq', 'gemini', 'openrouter'].forEach((p) => {
      if (order.indexOf(p) < 0) order.push(p);
    });

    const errors = [];
    if (!global.__aiCooldown) global.__aiCooldown = {};
    const now = Date.now();
    const cool = global.__aiCooldown;
    for (const p of order.slice(0, 3)) {
      if (!aiProviderOk(p)) { errors.push(p + ': cooling down'); continue; }
      try {
        if (p === 'gemini' && c.geminiKey) result = await callGemini(c.geminiKey, fullPrompt);
        else if (p === 'groq' && c.groqKey) result = await callGroq(c.groqKey, fullPrompt);
        else if (p === 'openrouter' && c.openrouterKey) result = await callOpenRouter(c.openrouterKey, fullPrompt);
        if (result) break;
      } catch (e) {
        errors.push(p + ': ' + (e.message || e)); try { aiProviderFail(p); } catch (_) {}
      }
    }

    if (!result) {
      return res.status(502).json({
        ok: false,
        error: 'All AI providers failed. Set keys in Admin → AI Settings. ' + errors.slice(0, 3).join(' | ')
      });
    }

    store.aiUsage[uk] = used + 1;
    saveStore(store);

    const html = extractHtml(result.text);
    res.json({
      ok: true,
      provider: result.provider,
      model: result.model || '',
      html,
      used: used + 1,
      limit: c.dailyLimit
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.post('/v1/ai/chat', async (req, res) => {
  try {
    try { await ensureAiLoaded(); } catch (e) {}
    const c = getAiConfig();
    if (!c.enabled) return res.status(503).json({ ok: false, error: 'AI disabled by admin' });

    const uid = String((req.body && req.body.uid) || '').trim().slice(0, 128);
    const message = String((req.body && req.body.message) || '').trim().slice(0, 2000);
    const action = String((req.body && req.body.action) || 'chat').slice(0, 40);
    let preferred = String((req.body && req.body.preferred) || c.preferred || 'auto').slice(0, 20);
    const fileName = String((req.body && req.body.fileName) || '').slice(0, 120);
    const maxCtx = action === 'chat' ? 3000 : 8000;
    const fileContent = String((req.body && req.body.fileContent) || '').slice(0, maxCtx);
    const projectHint = String((req.body && req.body.projectHint) || '').slice(0, 120);
    if (!uid || !message) return res.status(400).json({ ok: false, error: 'uid and message required' });

    if (!store.aiUsage) store.aiUsage = {};
    const uk = usageKey(uid);
    const used = store.aiUsage[uk] || 0;
    if (used >= c.dailyLimit) {
      return res.status(429).json({
        ok: false,
        error: 'Daily AI limit reached (' + c.dailyLimit + '). Try tomorrow.',
        ms: 0
      });
    }

    // Speed: always prefer Groq when available on auto/chat
    if ((preferred === 'auto' || preferred === '') && c.groqKey) preferred = 'groq';
    else if (preferred === 'auto' && c.geminiKey) preferred = 'gemini';

    let systemBits =
      'You are HopWeb AI inside a phone website builder app.\n' +
      'Talk like a helpful friend. User may write Hindi, Hinglish, or English — reply in the same style.\n' +
      'IMPORTANT: For greetings or casual talk (hi, suno, kaise ho, thanks) — reply in 1–3 short sentences. NO code blocks.\n' +
      'Only output code when the user clearly asks to create/fix/change a website, page, HTML, CSS, or JS.\n' +
      'When code is needed: prefer ONE complete self-contained index.html (inline <style> and <script>). Use a single ```html code fence.\n' +
      'Do not invent multiple files unless user asks. Do not give "how to run on PC" steps — this runs inside HopWeb Preview.\n';
    if (action === 'fix') {
      systemBits += 'MODE=FIX: Fix the provided file. Return the FULL fixed file in one code fence.\n';
    } else if (action === 'generate') {
      systemBits += 'MODE=GENERATE: Build what the user asked. One complete index.html in ```html.\n';
    } else if (action === 'game') {
      systemBits += 'MODE=GAME: Build a playable mobile HTML5 game (canvas or DOM). Touch controls, score, localStorage high score, restart. Prefer one index.html; multi-file fences ok with filenames.\n';
    } else {
      systemBits += 'MODE=CHAT: Converse first. Code only if requested.\n';
    }
    if (projectHint) systemBits += 'Project name: ' + projectHint + '\n';
    if (fileName && action !== 'chat') systemBits += 'Current file: ' + fileName + '\n';
    if (fileContent && action !== 'chat') systemBits += 'Current file content:\n' + fileContent + '\n';
    // For chat, only include tiny context if message seems code-related
    if (fileContent && action === 'chat' && /code|html|css|js|fix|bug|dark|design|page|website|site|button|color|layout|3d|anim/i.test(message)) {
      systemBits += 'Current file: ' + (fileName || 'index.html') + '\n';
      systemBits += 'Snippet:\n' + fileContent.slice(0, 2000) + '\n';
    }

    const fullPrompt = systemBits + '\nUser message: ' + message;

    const order = [];
    if (preferred === 'gemini' && c.geminiKey) order.push('gemini');
    else if (preferred === 'groq' && c.groqKey) order.push('groq');
    else if (preferred === 'openrouter' && c.openrouterKey) order.push('openrouter');
    ['groq', 'gemini', 'openrouter'].forEach((p) => {
      if (order.indexOf(p) < 0) order.push(p);
    });
    const tryOrder = order.slice(0, 1); // ONE provider only for speed

    const t0 = Date.now();
    let result = null;
    const errors = [];
    if (!global.__aiCooldown) global.__aiCooldown = {};
    const now = Date.now();
    const cool = global.__aiCooldown;
    for (const p of tryOrder) {
      try {
        if (p === 'gemini' && c.geminiKey) result = await callGemini(c.geminiKey, fullPrompt);
        else if (p === 'groq' && c.groqKey) result = await callGroq(c.groqKey, fullPrompt);
        else if (p === 'openrouter' && c.openrouterKey) result = await callOpenRouter(c.openrouterKey, fullPrompt);
        if (result) break;
      } catch (e) {
        errors.push(p + ': ' + (e.message || e)); try { aiProviderFail(p); } catch (_) {}
      }
    }
    // if primary failed, try one backup
    if (!result) {
      for (const p of order.slice(1, 2)) {
        try {
          if (p === 'gemini' && c.geminiKey) result = await callGemini(c.geminiKey, fullPrompt);
          else if (p === 'groq' && c.groqKey) result = await callGroq(c.groqKey, fullPrompt);
          else if (p === 'openrouter' && c.openrouterKey) result = await callOpenRouter(c.openrouterKey, fullPrompt);
          if (result) break;
        } catch (e) {
          errors.push(p + ': ' + (e.message || e));
        }
      }
    }
    const ms = Date.now() - t0;

    if (!result) {
      return res.status(502).json({
        ok: false,
        error: 'AI failed. ' + errors.slice(0, 2).join(' | '),
        ms
      });
    }

    store.aiUsage[uk] = used + 1;
    saveStore(store);

    res.json({
      ok: true,
      reply: result.text,
      provider: result.provider,
      model: result.model || '',
      used: used + 1,
      limit: c.dailyLimit,
      ms
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});


app.listen(PORT, () => {
  console.log('hopweb-notif-server on :' + PORT, 'fcm=' + fcmReady);
  if (API_KEY === 'change-me-hopweb-notif-key') {
    console.warn('WARNING: set HOPWEB_NOTIF_KEY env var before production');
  }
});
