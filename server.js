// ─────────────────────────────────────────────────────────────────────
//  REIMA PROXY SERVER
//  - Hides API keys from the frontend
//  - Rate-limits per IP (minute + day) and globally (cost cap)
//  - Routes /anthropic and /gemini to the respective providers
// ─────────────────────────────────────────────────────────────────────

const express = require('express');
const cors = require('cors');
const hoeffner = require('./hoeffner-feed');
const teppich = require('./teppich-feed');
const rugvista = require('./rugvista-feed');
const casamoro = require('./casamoro-feed');
const otto = require('./otto-feed');
const lampenwelt = require('./lampenwelt-feed');
const ikea = require('./ikea-feed');
const { similar, withModel } = require('./similar');
const { search, startDemos, getDemos } = require('./search');
// Product feeds by shop key (the frontend's SHOPS keys)
const FEEDS = { hoeffner, teppichde: teppich, rugvista, casamoro, otto, lampenwelt, ikea };

const app = express();

// ─── CORS ──────────────────────────────────────────────────────────
// Only allow requests from your own domains — prevents others from
// using your proxy on your bill. Set ALLOWED_ORIGINS env var to a
// comma-separated list of allowed origins (no spaces).
const DEFAULT_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:8080',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5500',
  'null',
];

function normalizeOrigin(s) {
  if (!s) return '';
  // Strip trailing slashes, lowercase scheme+host
  return s.trim().replace(/\/+$/, '').toLowerCase();
}

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(normalizeOrigin)
  : DEFAULT_ORIGINS.map(normalizeOrigin)
).filter(Boolean);

console.log('[cors] Allowed origins:', ALLOWED_ORIGINS);

app.use(cors({
  origin: (origin, callback) => {
    // Requests with no origin (curl, server-to-server) are allowed
    if (!origin) return callback(null, true);
    const norm = normalizeOrigin(origin);
    if (ALLOWED_ORIGINS.includes(norm)) {
      return callback(null, true);
    }
    console.warn(`[cors] Blocked origin: "${origin}" (normalized: "${norm}")`);
    // IMPORTANT: return false instead of throwing — throwing causes 500 on preflight
    return callback(null, false);
  },
  credentials: false,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Accept'],
}));

// Image-edit prompts include base64 image data — needs a generous body limit
app.use(express.json({ limit: '20mb' }));

// Trust the first proxy (Railway, Cloudflare, etc.) so x-forwarded-for is read correctly
app.set('trust proxy', 1);

// ─── CONFIG ────────────────────────────────────────────────────────
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const GEMINI_KEY    = process.env.GEMINI_API_KEY;
const PORT          = process.env.PORT || 3000;

if (!ANTHROPIC_KEY) console.warn('⚠ ANTHROPIC_API_KEY not set — /anthropic will fail');
if (!GEMINI_KEY)    console.warn('⚠ GEMINI_API_KEY not set — /gemini will fail');

// Rate limits — tweak in one place
const RL = {
  PER_IP_PER_MIN:  20,    // 20 requests per minute per IP
  PER_IP_PER_DAY:  200,   // 200 per day per IP
  GLOBAL_PER_DAY:  2000,  // hard cost cap across all users
};

// ─── RATE LIMITER ──────────────────────────────────────────────────
// In-memory counters. For multi-instance deployments use Redis instead.
const ipMinute = new Map();   // ip -> { count, resetAt }
const ipDay    = new Map();   // ip -> { count, resetAt }
const globalDay = { count: 0, resetAt: nextMidnightUTC() };

function nextMidnightUTC() {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
}

function getClientIp(req) {
  // x-forwarded-for can be a comma-separated list — take the first (client)
  // The first x-forwarded-for entry is set by the client and can be faked,
  // so prefer Railway's x-real-ip, then the last (proxy-added) entry.
  const real = req.headers['x-real-ip'];
  if (real) return String(real).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return xff.split(',').pop().trim();
  return req.ip || req.connection?.remoteAddress || 'unknown';
}

function checkRateLimit(req, res) {
  const now = Date.now();
  const ip  = getClientIp(req);

  // Reset windows if expired
  if (globalDay.resetAt <= now) {
    globalDay.count = 0;
    globalDay.resetAt = nextMidnightUTC();
  }

  // Global daily cap (cost protection)
  if (globalDay.count >= RL.GLOBAL_PER_DAY) {
    const retry = Math.ceil((globalDay.resetAt - now) / 1000);
    res.set('Retry-After', String(retry));
    res.status(429).json({
      error: 'Service is currently at capacity. Please try again tomorrow.',
      retry_after: retry,
      reason: 'global_daily_cap',
    });
    return false;
  }

  // Per-IP minute window
  let minRec = ipMinute.get(ip);
  if (!minRec || minRec.resetAt <= now) {
    minRec = { count: 0, resetAt: now + 60_000 };
    ipMinute.set(ip, minRec);
  }
  if (minRec.count >= RL.PER_IP_PER_MIN) {
    const retry = Math.ceil((minRec.resetAt - now) / 1000);
    res.set('Retry-After', String(retry));
    res.status(429).json({
      error: 'Too many requests, please slow down.',
      retry_after: retry,
      reason: 'ip_per_minute',
    });
    return false;
  }

  // Per-IP day window
  let dayRec = ipDay.get(ip);
  if (!dayRec || dayRec.resetAt <= now) {
    dayRec = { count: 0, resetAt: nextMidnightUTC() };
    ipDay.set(ip, dayRec);
  }
  if (dayRec.count >= RL.PER_IP_PER_DAY) {
    const retry = Math.ceil((dayRec.resetAt - now) / 1000);
    res.set('Retry-After', String(retry));
    res.status(429).json({
      error: 'Daily request limit reached for your IP.',
      retry_after: retry,
      reason: 'ip_per_day',
    });
    return false;
  }

  // OK — increment all
  minRec.count++;
  dayRec.count++;
  globalDay.count++;

  res.set('X-RateLimit-Remaining-Minute', String(RL.PER_IP_PER_MIN - minRec.count));
  res.set('X-RateLimit-Remaining-Day',    String(RL.PER_IP_PER_DAY - dayRec.count));
  return true;
}

// Cleanup expired records every 5 minutes (memory leak protection)
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of ipMinute) if (rec.resetAt <= now) ipMinute.delete(ip);
  for (const [ip, rec] of ipDay)    if (rec.resetAt <= now) ipDay.delete(ip);
}, 5 * 60_000);

// Paid endpoints only answer requests coming from faindz.de. CORS alone
// does not stop curl/scripts (no Origin header), this does.
function requireOrigin(req, res) {
  const origin = normalizeOrigin(req.headers.origin || '');
  if (origin && ALLOWED_ORIGINS.includes(origin)) return true;
  res.status(403).json({ error: 'Forbidden' });
  return false;
}

// ─── ROUTES ────────────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    rate_limits: RL,
    global_day_used: globalDay.count,
    global_day_remaining: RL.GLOBAL_PER_DAY - globalDay.count,
    hoeffner_feed: hoeffner.status(),
    teppich_feed: teppich.status(),
    rugvista_feed: rugvista.status(),
    casamoro_feed: casamoro.status(),
    otto_feed: otto.status(),
    lampenwelt_feed: lampenwelt.status(),
    ikea_feed: ikea.status(),
  });
});

// ─── PRODUCT SEARCH (Höffner via Awin feed) ───────────────────────
// Cheap (no paid API behind it), so it has its own, looser limit and
// doesn't count towards the AI cost cap above.
const productMinute = new Map();   // ip -> { count, resetAt }
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of productMinute) if (rec.resetAt <= now) productMinute.delete(ip);
}, 5 * 60_000);

// Body: { shop?, items: [{ text, material?, price?, alt? }, ...] }   (max 24 items)
//   shop = 'hoeffner' (default), 'teppichde', 'rugvista' or 'casamoro'
//   text = the product's search phrase, alt = its display title (fallback)
// Reply: { ready, results: [{ matched, sure, url?, results: [product, ...] }, ...] }
app.post('/products', (req, res) => {
  const ip = getClientIp(req);
  const now = Date.now();
  let rec = productMinute.get(ip);
  if (!rec || rec.resetAt <= now) { rec = { count: 0, resetAt: now + 60_000 }; productMinute.set(ip, rec); }
  if (++rec.count > 60) return res.status(429).json({ error: 'Too many requests' });

  const raw = Array.isArray(req.body?.items) ? req.body.items.slice(0, 24) : [];
  const items = raw.map(q => ({
    text: String(q?.text || '').slice(0, 200),
    material: String(q?.material || '').slice(0, 80),
    price: String(q?.price || '').slice(0, 40),
    alt: String(q?.alt || '').slice(0, 120),
  }));
  const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || 4, 1), 8);

  const feed = FEEDS[req.body?.shop] || hoeffner;
  const results = feed.searchMany(items, limit);
  // Feed not loaded yet (cold start): the frontend falls back to category links
  if (!results) return res.json({ ready: false, results: [] });
  res.set('Cache-Control', 'no-store');
  res.json({ ready: true, results });
});

// ─── MATCHING CHECK ───────────────────────────────────────────────
// GET /debug/match?q=Sofa grün|Schrank weiß|...  (max 60 queries)
// For each query and shop: how many products the feed rules find, and the
// first two titles. Feed matching only, no Gemini call, nothing stored.
app.get('/debug/match', (req, res) => {
  const ip = getClientIp(req);
  const now = Date.now();
  let rec = productMinute.get(ip);
  if (!rec || rec.resetAt <= now) { rec = { count: 0, resetAt: now + 60_000 }; productMinute.set(ip, rec); }
  if (++rec.count > 30) return res.status(429).json({ error: 'Too many requests' });
  const qs = String(req.query.q || '').split('|').map(s => s.trim()).filter(Boolean).slice(0, 60);
  const shops = String(req.query.shops || Object.keys(FEEDS).join(',')).split(',').filter(k => FEEDS[k]);
  const out = qs.map(q => {
    const row = { q };
    for (const k of shops) {
      const r = (FEEDS[k].searchMany([{ text: q }], 3) || [])[0];
      row[k] = !r ? 'not-ready' : !r.matched ? '-' : (r.results || []).length + ': ' + (r.results || []).slice(0, 2).map(p => String(p.title).slice(0, 48)).join(' | ');
    }
    return row;
  });
  res.set('Cache-Control', 'no-store');
  res.json(out);
});

// GET /debug/cats?shop=otto&q=schr  -> category paths in the loaded index (with counts)
app.get('/debug/cats', (req, res) => {
  const feed = FEEDS[req.query.shop];
  const idx = feed && feed._index && feed._index();
  if (!idx) return res.json({ error: 'no index' });
  const re = new RegExp(String(req.query.q || '.').slice(0, 60), 'i');
  res.set('Cache-Control', 'no-store');
  if (req.query.raw && feed.categories && feed.categories()) return res.json(feed.categories().filter(([k]) => re.test(k)).slice(0, 3000).map(([k, v]) => v + ' ' + k));
  const c = new Map();
  for (const it of (idx.items || idx.models || [])) if (re.test(it.path || '')) c.set(it.path, (c.get(it.path) || 0) + 1);
  res.set('Cache-Control', 'no-store');
  res.json([...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3000).map(([k, v]) => v + ' ' + k));
});

// GET /debug/demo -> the demo searches of the search page (titles, prices, image links)
app.get('/debug/demo', (req, res) => { res.set('Cache-Control', 'no-store'); res.json(getDemos()); });

// GET /debug/rules?shop=otto -> rule category paths that match no product
app.get('/debug/rules', (req, res) => {
  const feed = FEEDS[req.query.shop];
  const idx = feed && feed._index && feed._index();
  if (!idx) return res.json({ error: 'no index' });
  const rules = idx.rules || require('./hoeffner-match').TYPE_RULES;
  const paths = (idx.items || idx.models || []).map(it => it.path || '');
  const dead = [];
  rules.forEach(([re, ps]) => {
    for (const raw of ps) {
      const p0 = raw.split('@')[0]; const exact = p0.endsWith('='); const p = exact ? p0.slice(0, -1) : p0;
      const n = paths.filter(x => x === p || (!exact && x.startsWith(p + ' >'))).length;
      if (!n) dead.push(String(re).slice(0, 60) + '  ->  ' + p);
    }
  });
  res.set('Cache-Control', 'no-store');
  res.json({ rules: rules.length, dead });
});

// ─── PARTNERSHOP PRICES ───────────────────────────────────────────
// The /shop pages list hand-picked products with the price they had when
// picked. This returns today's price, or null when a product is gone, so
// the page can hide it. Body: { items: [{ shop, link }, ...] } (max 80)
app.post('/shop/prices', (req, res) => {
  const ip = getClientIp(req);
  const now = Date.now();
  let rec = productMinute.get(ip);
  if (!rec || rec.resetAt <= now) { rec = { count: 0, resetAt: now + 60_000 }; productMinute.set(ip, rec); }
  if (++rec.count > 60) return res.status(429).json({ error: 'Too many requests' });

  const raw = Array.isArray(req.body?.items) ? req.body.items.slice(0, 80) : [];
  const results = new Array(raw.length).fill(null);
  const byShop = {};
  raw.forEach((it, i) => {
    const shop = String(it?.shop || '');
    if (!FEEDS[shop]) return;
    (byShop[shop] = byShop[shop] || []).push([i, String(it?.link || '')]);
  });
  let ready = true;
  for (const [shop, list] of Object.entries(byShop)) {
    const found = FEEDS[shop].lookup(list.map(([, l]) => l));
    if (!found) { ready = false; continue; }
    list.forEach(([i], k) => { results[i] = found[k]; });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ ready, results });
});

// ─── SIMILAR PRODUCTS (picture check, see similar.js) ────────────
// Paid (one small Gemini call per product), so it counts like /gemini.
app.post('/similar', async (req, res) => {
  if (!requireOrigin(req, res)) return;
  if (!checkRateLimit(req, res)) return;
  if (!GEMINI_KEY) return res.status(500).json({ error: 'GEMINI_API_KEY missing' });
  try {
    const out = await withModel('image', () => similar(req.body, FEEDS, GEMINI_KEY));
    if (out.error) return res.status(400).json(out);
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (err) {
    console.error('similar error:', err);
    res.status(502).json({ error: 'similar failed' });
  }
});

// ─── FAINDZ SEARCH (text / link / photo → partner products, see search.js) ──
// Paid (two small Gemini calls), so it counts like /gemini.
app.post('/search', async (req, res) => {
  if (!requireOrigin(req, res)) return;
  if (!checkRateLimit(req, res)) return;
  if (!GEMINI_KEY) return res.status(500).json({ error: 'GEMINI_API_KEY missing' });
  try {
    // a photo, a product link or "more like this" needs the photo model, plain words the cheaper one
    const b = req.body || {}, kind = (b.image || b.like || b.url) ? 'image' : 'text';
    // QA branch only: force one model for the whole search
    const QA_OK = new Set(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);
    const used = { force: QA_OK.has(String(req.headers['x-qa-model'] || '')) ? String(req.headers['x-qa-model']) : '' };
    const out = await withModel(kind, () => search(req.body, FEEDS, GEMINI_KEY), used);
    if (used.used && used.used.length) res.set('X-Model', [...new Set(used.used)].join(','));
    if (out.error) return res.status(out.error === 'busy' ? 429 : 400).json(out);
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (err) {
    console.error('search error:', err);
    res.status(502).json({ error: 'search failed' });
  }
});

// Ready-made example searches for the search page (no AI call per visitor)
// Shop clicks from the search page (counted here, Vercel's custom events need a paid plan).
// Sent as text/plain so the browser needs no preflight; no AI call, nothing stored but the log line.
app.post('/click', express.text({ type: '*/*', limit: '2kb' }), (req, res) => {
  let b = {};
  try { b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch {}
  const clean = v => String(v || '').replace(/[\r\n]/g, ' ').slice(0, 80);
  console.log(`[click] ${clean(b.shop)} · ${clean(b.where)} · "${clean(b.q)}" · ${clean(b.title)}`);
  res.status(204).end();
});

app.get('/search/demo', (req, res) => {
  const d = getDemos();
  res.set('Cache-Control', d.list && d.list.length ? 'public, max-age=300' : 'no-store');
  res.json(d);
});

// Anthropic Messages API proxy
const ANTHROPIC_MODELS = new Set(['claude-haiku-5-5', 'claude-sonnet-5-5']);
app.post('/anthropic', async (req, res) => {
  if (!requireOrigin(req, res)) return;
  if (!checkRateLimit(req, res)) return;
  if (!ANTHROPIC_MODELS.has(req.body?.model)) {
    return res.status(400).json({ error: 'Model not allowed' });
  }
  req.body.max_tokens = Math.min(parseInt(req.body.max_tokens, 10) || 1024, 4096);
  if (!ANTHROPIC_KEY) {
    return res.status(500).json({ error: 'Server misconfigured: ANTHROPIC_API_KEY missing' });
  }

  try {
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(req.body),
    });

    const text = await upstream.text();
    res.status(upstream.status);
    res.set('Content-Type', upstream.headers.get('content-type') || 'application/json');
    res.send(text);
  } catch (err) {
    console.error('Anthropic proxy error:', err);
    res.status(502).json({ error: 'Upstream Anthropic request failed' });
  }
});

// Gemini image generation/edit proxy
// Frontend sends: { model: 'gemini-2.5-flash-image', body: {...} }
app.post('/gemini', async (req, res) => {
  if (!requireOrigin(req, res)) return;
  if (!checkRateLimit(req, res)) return;
  if (!GEMINI_KEY) {
    return res.status(500).json({ error: 'Server misconfigured: GEMINI_API_KEY missing' });
  }

  const model = req.body?.model || 'gemini-2.5-flash-image';
  const body  = req.body?.body  || {};

  // Whitelist allowed models so the frontend can't ask for something pricey
  const ALLOWED_MODELS = new Set([
    'gemini-2.5-flash-image',
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-nano-banana-2.1',
    'gemini-3-pro-image',
  ]);
  if (!ALLOWED_MODELS.has(model)) {
    return res.status(400).json({ error: `Model not allowed: ${model}` });
  }

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_KEY)}`;
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const text = await upstream.text();
    res.status(upstream.status);
    res.set('Content-Type', upstream.headers.get('content-type') || 'application/json');
    res.send(text);
  } catch (err) {
    console.error('Gemini proxy error:', err);
    res.status(502).json({ error: 'Upstream Gemini request failed' });
  }
});

// ─── START ─────────────────────────────────────────────────────────
hoeffner.load();
teppich.load();
rugvista.load();
casamoro.load();
// OTTO last: the biggest download, the others are ready before it
setTimeout(() => otto.load(), 30_000);
setTimeout(() => lampenwelt.load(), 60_000);
// QA branch: no IKEA download (TradeDoubler limits), the same for every model
// setTimeout(() => ikea.load(), 90_000);
if (false && GEMINI_KEY) startDemos(FEEDS, GEMINI_KEY, () => otto.status().ready && hoeffner.status().ready);

app.listen(PORT, () => {
  console.log(`✅ Reima proxy listening on http://localhost:${PORT}`);
  console.log(`   Rate limits: ${RL.PER_IP_PER_MIN}/min, ${RL.PER_IP_PER_DAY}/day per IP, ${RL.GLOBAL_PER_DAY}/day global`);
});
