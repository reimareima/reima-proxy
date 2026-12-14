// ─────────────────────────────────────────────────────────────────────
//  IKEA FEED (TradeDoubler)
//  ~33.000 products. TradeDoubler's paged API stops after 1.000 products,
//  so the "unlimited" file is read instead (JSON, streamed). The first
//  request after a while answers 202 ("file will be created"): we retry.
//  While streaming we keep living furniture, lights, textiles and decor
//  (see ikea-match.js); matching reuses hoeffner-match.js like OTTO.
//
//  Config (Railway variables):
//    TRADEDOUBLER_TOKEN   product feed token of the publisher account
//    IKEA_FEED_ID         optional, default 30226 = Ikea DE Standard
// ─────────────────────────────────────────────────────────────────────

const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');
const { Readable } = require('stream');
const { shapeRow, buildIndex, search } = require('./ikea-match');

const TOKEN = (process.env.TRADEDOUBLER_TOKEN || '').trim();
const FEED_ID = (process.env.IKEA_FEED_ID || '30226').trim();
const REFRESH_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;

const feedUrl = () => TOKEN ? `https://api.tradedoubler.com/1.0/productsUnlimited.json;fid=${FEED_ID}?token=${TOKEN}` : '';

const state = { index: null, loadedAt: 0, count: 0, rows: 0, loading: false, error: null, cats: null };

// Streams the objects of the outermost array(s) out of a large JSON text:
// {"productHeader":..,"products":[{..},{..}]} -> each product, one by one.
async function* jsonObjects(stream) {
  const stack = [];
  let inStr = false, esc = false, buf = null, capDepth = -1;
  const dec = new StringDecoder('utf8');
  for await (const chunk of stream) {
    const s = dec.write(chunk);
    let start = buf === null ? -1 : 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{' || c === '[') {
        if (c === '{' && capDepth < 0 && stack[stack.length - 1] === '[') { capDepth = stack.length; start = i; buf = ''; }
        stack.push(c);
      } else if (c === '}' || c === ']') {
        stack.pop();
        if (c === '}' && capDepth >= 0 && stack.length === capDepth) {
          const text = buf + s.slice(start, i + 1);
          buf = null; capDepth = -1; start = -1;
          try { yield JSON.parse(text); } catch { /* skip a broken record */ }
        }
      }
    }
    if (buf !== null) { buf += s.slice(start); }
  }
}

async function load() {
  if (state.loading) return;
  const url = feedUrl();
  if (!url) { state.error = 'TRADEDOUBLER_TOKEN not set'; return; }
  state.loading = true;
  const started = Date.now();
  try {
    const res = await fetch(url);
    if (res.status === 202) throw new Error('file is being created (202), retry later');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let body = Readable.fromWeb(res.body);
    // gzip or not: look at the first bytes
    const it = body[Symbol.asyncIterator]();
    const first = await it.next();
    const head = first.value || Buffer.alloc(0);
    const rest = Readable.from((async function* () { yield head; for (;;) { const n = await it.next(); if (n.done) return; yield n.value; } })());
    body = head[0] === 0x1f && head[1] === 0x8b ? rest.pipe(zlib.createGunzip()) : rest;
    const kept = [];
    const seen = new Set();
    const cats = new Map();
    let rows = 0;
    for await (const p of jsonObjects(body)) {
      if (!p || !p.name || !p.offers) continue;
      rows++;
      const s = shapeRow(p, seen, cats);
      if (s) kept.push(s);
    }
    if (rows < 10000) throw new Error(`feed looks incomplete (${rows} rows)`);
    state.index = buildIndex(kept);
    state.count = state.index.items.length;
    state.rows = rows;
    state.cats = [...cats.entries()].sort((a, b) => b[1] - a[1]);
    state.loadedAt = Date.now();
    state.error = null;
    console.log(`[ikea] feed loaded: ${state.count} products kept of ${rows} rows in ${Math.round((Date.now() - started) / 1000)}s`);
    setTimeout(load, REFRESH_MS);
  } catch (err) {
    state.error = err.message;
    console.error('[ikea] feed load failed:', err.message);
    setTimeout(load, RETRY_MS);
  } finally {
    state.loading = false;
  }
}

function status() {
  return {
    ready: !!state.index,
    products: state.count,
    rows: state.rows,
    loaded_at: state.loadedAt ? new Date(state.loadedAt).toISOString() : null,
    loading: state.loading,
    error: state.error,
  };
}

function searchMany(items, limit) {
  if (!state.index) return null;
  return items.map(q => {
    try { return search(state.index, q, limit); }
    catch (err) { console.error('[ikea] search error:', err.message); return { matched: false, results: [] }; }
  });
}

// Current price of hand-picked products (Partnershop), by TradeDoubler link
let byLink = null, byLinkFor = null;
function lookup(links) {
  if (!state.index) return null;
  if (byLinkFor !== state.index) {
    byLink = new Map();
    for (const v of state.index.items) if (v.link && !byLink.has(v.link)) byLink.set(v.link, v);
    byLinkFor = state.index;
  }
  return links.map(l => {
    const v = byLink.get(l);
    return v ? { price: v.price, oldPrice: v.oldPrice > v.price ? v.oldPrice : 0 } : null;
  });
}

// Category counts of the whole feed (to keep the matching rules right)
const categories = () => state.cats;

module.exports = { load, status, searchMany, lookup, categories, _index: () => state.index };
