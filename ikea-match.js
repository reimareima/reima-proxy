// ─────────────────────────────────────────────────────────────────────
//  IKEA PRODUCT MATCHING
//  Input: products of the TradeDoubler feed "Ikea DE Standard" (fid 30226).
//  Same scoring as Höffner/OTTO (hoeffner-match), with IKEA's category
//  paths ("Sofas & Sessel > Sessel > Polstersessel"). Kept: living
//  furniture, lights, textiles and decor. Not kept: kitchen and wardrobe
//  system parts, appliances, bathroom fittings, office, baby, spare parts.
// ─────────────────────────────────────────────────────────────────────

const { buildIndex: hBuild, search: hSearch } = require('./hoeffner-match');
const { colourOf } = require('./otto-match');

const IKEA_RULES = [];
const IKEA_EXCLUDE = /außen|aussen|garten|outdoor|solar|büro|buero/;
const KEEP_RE = /./;

const fieldsOf = p => { const f = {}; for (const x of p.fields || []) f[x.name] = x.value; return f; };

function shapeRow(p, seen, cats) {
  const f = fieldsOf(p);
  const path = String(f.category_type || (p.categories || []).map(c => c.name).join(' > ')).replace(/\s+/g, ' ').trim();
  if (cats) cats.set(path, (cats.get(path) || 0) + 1);
  if (!KEEP_RE.test(path)) return null;
  const o = (p.offers || [])[0];
  if (!o || (o.availability && !/in stock/i.test(o.availability))) return null;
  const price = parseFloat(((o.priceHistory || [])[0] || {}).price?.value) || 0;
  if (!price) return null;
  const title = String(p.shortDescription || p.name || '').replace(/^IKEA\s+/i, '').trim();
  const colour = colourOf(f.color || '', title);
  const key = `${title.toLowerCase()}`;
  if (seen.has(key)) return null;
  seen.add(key);
  return {
    aw_product_id: (p.identifiers || {}).sku || o.sourceProductId,
    product_name: title,
    merchant_product_category_path: path,
    search_price: price,
    product_price_old: 0,
    colour,
    custom_2: [f.color, f.material].filter(Boolean).join(' '),
    description: String(p.description || '').slice(0, 400),
    aw_image_url: (p.productImage || {}).url || f.image_link_thumb || '',
    aw_deep_link: o.productUrl,
    delivery_time: '',
  };
}

function buildIndex(shaped) {
  const index = hBuild(shaped);
  index.rules = IKEA_RULES;
  index.exclude = IKEA_EXCLUDE;
  // IKEA pictures: the "_s5" size is 2000 px; the "_s3" size is 400 px
  for (const it of index.items) it.image = String(it.image2 || it.image);
  return index;
}

function search(index, q, limit = 4) {
  const r = hSearch(index, q, limit);
  for (const p of r.results || []) { p.full = String(p.title); p.title = String(p.title).slice(0, 90); }
  return r;
}

module.exports = { shapeRow, buildIndex, search, IKEA_RULES };
