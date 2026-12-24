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


/* ---------- AI (keys set from Admin panel, never from APK) ---------- */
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
  // Discover models that actually support generateContent for this key
  let models = [];
  try {
    const lr = await fetch('https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(key));
    const lj = await lr.json();
    if (lr.ok && Array.isArray(lj.models)) {
      models = lj.models
        .filter((m) => {
          const methods = m.supportedGenerationMethods || m.supported_generation_methods || [];
          return methods.indexOf('generateContent') >= 0;
        })
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean);
      // Prefer flash / pro style models first
      models.sort((a, b) => {
        const score = (n) => {
          let s = 0;
          if (/flash/i.test(n)) s += 5;
          if (/3\.8|2\.5|2\.0|1\.5/i.test(n)) s += 3;
          if (/pro/i.test(n)) s += 2;
          if (/embed|tts|image|vision/i.test(n)) s -= 10;
          return s;
        };
        return score(b) - score(a);
      });
    }
  } catch (e) {}
  if (!models.length) {
    models = ['gemini-3.8-flash', 'gemini-2.5-flash', 'gemini-flash-latest', 'gemini-pro', 'gemini-2.0-flash'];
  }
  // Try top few only
  models = models.slice(0, 3); // speed: try top 3 only
  let lastErr = 'Gemini failed';
  for (const model of models) {
    try {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(key);
      const body = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.35, maxOutputTokens: 4096 }
      };
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const j = await r.json();
      if (!r.ok) {
        lastErr = (j.error && j.error.message) || ('Gemini HTTP ' + r.status);
        continue;
      }
      const text = (((j.candidates || [])[0] || {}).content || {}).parts;
      const out = (text || []).map((p) => p.text || '').join('');
      if (!out) { lastErr = 'Gemini empty'; continue; }
      return { provider: 'gemini', text: out, model: model };
    } catch (e) {
      lastErr = e.message || String(e);
    }
  }
  throw new Error(lastErr);
}

async function callGroq(key, prompt) {
  // Only currently supported Groq models (no decommissioned mixtral etc.)
  const models = [
    'llama-3.1-8b-instant',
    'llama-3.3-70b-versatile',
    'gemma2-9b-it'
  ];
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
          temperature: 0.4,
          max_tokens: 4096,
          messages: [
            { role: 'system', content: 'You are a senior web developer. Output only code unless asked otherwise.' },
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
  // Prefer free-tier model IDs only (paid needs credits)
  const models = [
    'openrouter/auto',
    'meta-llama/llama-3.3-70b-instruct:free',
    'meta-llama/llama-3.1-8b-instruct:free',
    'google/gemma-3-4b-it:free',
    'mistralai/mistral-7b-instruct:free',
    'qwen/qwen3-4b:free'
  ];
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
          temperature: 0.4,
          max_tokens: 4096,
          messages: [
            { role: 'system', content: 'You are a senior web developer. Output only code unless asked otherwise.' },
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
  return (
    'Create a complete single-file website as ONE index.html file (inline CSS + JS).\n' +
    'Mode: ' + m + '\n' +
    'User request: ' + String(userPrompt || '').slice(0, 1500) + '\n\n' +
    'Rules:\n' +
    '- Output ONLY the HTML document starting with <!DOCTYPE html>. No markdown fences.\n' +
    '- Mobile-first, modern, beautiful UI, working buttons if needed.\n' +
    '- No external paid APIs. CDN for fonts/icons OK.\n' +
    '- Keep under ~25KB if possible.\n'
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

app.get('/v1/ai/status', authAdmin, (req, res) => {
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
    openrouterMasked: maskKey(c.openrouterKey)
  });
});

app.post('/v1/ai/keys', authAdmin, (req, res) => {
  if (!store.ai) store.ai = {};
  const b = req.body || {};
  if (typeof b.enabled === 'boolean') store.ai.enabled = b.enabled;
  if (b.preferred) store.ai.preferred = String(b.preferred).slice(0, 20);
  if (b.dailyLimit != null) store.ai.dailyLimit = Math.min(50, Math.max(1, parseInt(b.dailyLimit, 10) || 5));
  // empty string = clear; undefined = leave unchanged; non-empty = set
  if (typeof b.geminiKey === 'string') store.ai.geminiKey = b.geminiKey.trim().slice(0, 300);
  if (typeof b.groqKey === 'string') store.ai.groqKey = b.groqKey.trim().slice(0, 300);
  if (typeof b.openrouterKey === 'string') store.ai.openrouterKey = b.openrouterKey.trim().slice(0, 300);
  saveStore(store);
  const c = getAiConfig();
  res.json({
    ok: true,
    enabled: c.enabled,
    preferred: c.preferred,
    dailyLimit: c.dailyLimit,
    gemini: !!c.geminiKey,
    groq: !!c.groqKey,
    openrouter: !!c.openrouterKey
  });
});

app.post('/v1/ai/generate', async (req, res) => {
  try {
    const c = getAiConfig();
    if (!c.enabled) return res.status(503).json({ ok: false, error: 'AI disabled by admin' });

    const uid = String((req.body && req.body.uid) || '').trim().slice(0, 128);
    const prompt = String((req.body && req.body.prompt) || '').trim().slice(0, 1500);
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
    // auto fallback chain
    ['gemini', 'groq', 'openrouter'].forEach((p) => {
      if (order.indexOf(p) < 0) order.push(p);
    });

    const errors = [];
    for (const p of order) {
      try {
        if (p === 'gemini' && c.geminiKey) result = await callGemini(c.geminiKey, fullPrompt);
        else if (p === 'groq' && c.groqKey) result = await callGroq(c.groqKey, fullPrompt);
        else if (p === 'openrouter' && c.openrouterKey) result = await callOpenRouter(c.openrouterKey, fullPrompt);
        if (result) break;
      } catch (e) {
        errors.push(p + ': ' + (e.message || e));
      }
    }

    if (!result) {
      return res.status(502).json({
        ok: false,
        error: 'All AI providers failed. Set keys in Admin → AI Settings. ' + errors.slice(0, 3).join(' | ')
      });
    }

    store.aiUsage[uk] = used + 1;
    // prune old usage keys occasionally
    const keys = Object.keys(store.aiUsage);
    if (keys.length > 5000) {
      keys.slice(0, keys.length - 4000).forEach((k) => delete store.aiUsage[k]);
    }
    saveStore(store);

    const html = extractHtml(result.text);
    res.json({
      ok: true,
      provider: result.provider,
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
    const c = getAiConfig();
    if (!c.enabled) return res.status(503).json({ ok: false, error: 'AI disabled by admin' });

    const uid = String((req.body && req.body.uid) || '').trim().slice(0, 128);
    const message = String((req.body && req.body.message) || '').trim().slice(0, 2500);
    const action = String((req.body && req.body.action) || 'chat').slice(0, 40);
    let preferred = String((req.body && req.body.preferred) || c.preferred || 'auto').slice(0, 20);
    const fileName = String((req.body && req.body.fileName) || '').slice(0, 120);
    // Keep context short for speed (chat especially)
    const maxCtx = action === 'chat' ? 4000 : 10000;
    const fileContent = String((req.body && req.body.fileContent) || '').slice(0, maxCtx);
    const projectHint = String((req.body && req.body.projectHint) || '').slice(0, 200);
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

    // Fast path: for simple chat prefer Groq first (usually fastest free tier)
    if (preferred === 'auto' && action === 'chat' && c.groqKey) preferred = 'groq';
    else if (preferred === 'auto' && c.geminiKey) preferred = 'gemini';

    let systemBits =
      'HopWeb AI: expert web dev helper. Be concise. Prefer working HTML/CSS/JS.\n' +
      'If returning a full file, put it in one ```html (or css/js) code block.\n';
    if (action === 'fix') systemBits += 'Fix the file. Return FULL fixed file in a code fence.\n';
    if (action === 'generate') systemBits += 'Generate complete working code in a code fence.\n';
    if (projectHint) systemBits += 'Project: ' + projectHint + '\n';
    if (fileName) systemBits += 'File: ' + fileName + '\n';
    if (fileContent) systemBits += 'Content:\n' + fileContent + '\n';

    const fullPrompt = systemBits + '\nUser: ' + message;

    const order = [];
    if (preferred === 'gemini' && c.geminiKey) order.push('gemini');
    else if (preferred === 'groq' && c.groqKey) order.push('groq');
    else if (preferred === 'openrouter' && c.openrouterKey) order.push('openrouter');
    // fallback — for speed try at most 2 providers
    ['groq', 'gemini', 'openrouter'].forEach((p) => {
      if (order.indexOf(p) < 0) order.push(p);
    });
    const tryOrder = order.slice(0, 2);

    const t0 = Date.now();
    let result = null;
    const errors = [];
    for (const p of tryOrder) {
      try {
        if (p === 'gemini' && c.geminiKey) result = await callGemini(c.geminiKey, fullPrompt);
        else if (p === 'groq' && c.groqKey) result = await callGroq(c.groqKey, fullPrompt);
        else if (p === 'openrouter' && c.openrouterKey) result = await callOpenRouter(c.openrouterKey, fullPrompt);
        if (result) break;
      } catch (e) {
        errors.push(p + ': ' + (e.message || e));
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
