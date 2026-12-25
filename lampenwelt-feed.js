// ─────────────────────────────────────────────────────────────────────
//  LAMPENWELT FEED (Awin)
//  ~42.000 lamps. While streaming we keep indoor living lights only
//  (see lampenwelt-match.js), one row per product. Matching reuses
//  hoeffner-match.js like OTTO.
//
//  Config (Railway variables):
//    AWIN_API_KEY         the same Awin product-feed key Höffner uses
//    LAMPENWELT_FEED_ID   optional, default 23157 = Lampenwelt DE
// ─────────────────────────────────────────────────────────────────────

const zlib = require('zlib');
const { Readable } = require('stream');
const { parse } = require('csv-parse');
const { fixRow } = require('./fix-text');
const { sizeText } = require('./dims');
const { shapeRow, buildIndex, search } = require('./lampenwelt-match');

const API_KEY = (process.env.AWIN_API_KEY || '').trim();
const FEED_ID = (process.env.LAMPENWELT_FEED_ID || '23157').trim();
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 20 * 60 * 1000;

const COLUMNS = [
  'aw_product_id', 'aw_deep_link', 'aw_image_url', 'product_name', 'search_price',
  'product_price_old', 'colour', 'merchant_product_category_path', 'parent_product_id',
  'in_stock', 'delivery_time', 'description',
];

function feedUrl() {
  if (!API_KEY) return '';
  const cols = COLUMNS.map(encodeURIComponent).join('%2C');
  return `https://productdata.awin.com/datafeed/download/apikey/${API_KEY}/fid/${FEED_ID}/format/csv/language/de/delimiter/%2C/compression/gzip/columns/${cols}/`;
}

const state = { index: null, loadedAt: 0, count: 0, rows: 0, loading: false, error: null };

async function load() {
  if (state.loading) return;
  const url = feedUrl();
  if (!url) { state.error = 'AWIN_API_KEY not set'; return; }
  state.loading = true;
  const started = Date.now();
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const kept = [];
    const seen = new Set();
    let rows = 0;
    const parser = Readable.fromWeb(res.body)
      .pipe(zlib.createGunzip())
      .pipe(parse({ columns: true, relax_quotes: true, relax_column_count: true, skip_empty_lines: true }));
    for await (const r of parser) {
      fixRow(r);
      rows++;
      const s = shapeRow(r, seen);
      if (s) s.size_text = sizeText(r);   // only for rows we keep
      if (s) kept.push(s);
    }
    if (rows < 10000) throw new Error(`feed looks incomplete (${rows} rows)`);
    state.index = buildIndex(kept);
    state.count = state.index.items.length;
    state.rows = rows;
    state.loadedAt = Date.now();
    state.error = null;
    console.log(`[lampenwelt] feed loaded: ${state.count} products kept of ${rows} rows in ${Math.round((Date.now() - started) / 1000)}s`);
    setTimeout(load, REFRESH_MS);
  } catch (err) {
    state.error = err.message;
    console.error('[lampenwelt] feed load failed:', err.message);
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
    catch (err) { console.error('[lampenwelt] search error:', err.message); return { matched: false, results: [] }; }
  });
}

// Current price of hand-picked products (Partnershop), by Awin link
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

module.exports = { load, status, searchMany, lookup, _index: () => state.index };
