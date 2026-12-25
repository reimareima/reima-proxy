// ─────────────────────────────────────────────────────────────────────
//  LAMPENWELT PRODUCT MATCHING
//  Input: rows of the Awin feed "Lampenwelt DE" (fid 23157, ~42.000
//  lamps). Same scoring as Höffner/OTTO (hoeffner-match), with
//  Lampenwelt's own category paths. Only indoor living lights are kept:
//  no outdoor, office, technical light, Christmas or spare parts.
// ─────────────────────────────────────────────────────────────────────

const { buildIndex: hBuild, search: hSearch } = require('./hoeffner-match');
const { colourOf } = require('./otto-match');

const I = 'Innenleuchten > ';
const LW_RULES = [
  [/schreibtisch(lampe|leuchte)|leselampe|klemmleuchte/, [I + 'Tischlampen > Schreibtischleuchten', I + 'Tischlampen > Klemmleuchten@0.8']],
  [/nachttisch(lampe|leuchte)/, ['Zimmerlampen > Schlafzimmer Lampen > Nachttischlampen', I + 'Tischlampen@0.8']],
  [/bogen(lampe|leuchte)/, [I + 'Stehlampen > Bogenlampen', I + 'Stehlampen@0.6']],
  [/deckenfluter/, [I + 'Stehlampen > Deckenfluter', I + 'Stehlampen@0.6']],
  [/kronleuchter|lüster|luester/, [I + 'Kronleuchter', I + 'Pendelleuchten & Hängelampen@0.6']],
  [/lampenschirm/, [I + 'Lampenschirme']],
  [/pendel(leuchte|lampe)|hänge(leuchte|lampe)|haenge(leuchte|lampe)|esstischlampe/, [I + 'Pendelleuchten & Hängelampen', I + 'Kronleuchter@0.5']],
  [/decken(leuchte|lampe)/, [I + 'Deckenleuchten', I + 'Pendelleuchten & Hängelampen@0.5']],
  [/steh(leuchte|lampe)/, [I + 'Stehlampen']],
  [/tisch(leuchte|lampe)/, [I + 'Tischlampen', 'Zimmerlampen > Schlafzimmer Lampen > Nachttischlampen@0.8']],
  [/wand(leuchte|lampe)/, [I + 'Wandleuchten']],
  [/strahler|spot/, [I + 'Strahler und Spots']],
  [/lichterkette/, ['Dekoleuchten > Lichterkette > Lichterketten Innen', 'Dekoleuchten > Lichterkette@0.7']],
  [/dekoleuchte|dekolampe|led-?kerze/, ['Dekoleuchten > Dekorationsleuchten Innen', 'Dekoleuchten > LED-Kerzen@0.8']],
  [/(^|\s)(lampe|leuchte)n?(\s|$)/, [I + 'Tischlampen@0.8', I + 'Stehlampen@0.8', I + 'Pendelleuchten & Hängelampen@0.8']],
];
const LW_EXCLUDE = /außen|aussen|garten|outdoor|solar|büro|buero|ventilator|einbau|schiene|weihnacht/;
const KEEP_RE = /^(Innenleuchten > (Pendelleuchten|Deckenleuchten|Wandleuchten|Tischlampen|Stehlampen|Kronleuchter|Lampenschirme|Strahler und Spots)|Zimmerlampen > Schlafzimmer Lampen > Nachttischlampen|Dekoleuchten > (Lichterkette > Lichterketten Innen|Dekorationsleuchten Innen|LED-Kerzen))/;

function shapeRow(r, seen) {
  const path = String(r.merchant_product_category_path || '');
  if (!KEEP_RE.test(path)) return null;
  if (r.in_stock === '0') return null;
  // salt-crystal and tealight holders sit among the table lamps
  if (/salzkristall|salzlampe|salzstein|teelicht|kerzenhalter|baufassung|fassung\b|leuchtmittel|ersatzglas|ersatzschirm/i.test(r.product_name || '')) return null;
  const key = `${r.parent_product_id || r.aw_product_id}`;
  if (seen.has(key)) return null;
  seen.add(key);
  return {
    aw_product_id: r.aw_product_id,
    product_name: r.product_name,
    merchant_product_category_path: path,
    search_price: r.search_price,
    product_price_old: r.product_price_old,
    colour: colourOf(r.colour, r.product_name),
    custom_2: r.colour || '',          // the full colour text ("Schwarz, gold") helps the scoring as material words
    description: '',
    size_text: r.size_text || '',
    aw_image_url: r.aw_image_url,
    aw_deep_link: r.aw_deep_link,
    delivery_time: r.delivery_time,
  };
}

function buildIndex(shaped) {
  const index = hBuild(shaped);
  index.rules = LW_RULES;
  index.exclude = LW_EXCLUDE;
  // the productserve picture in a sharper size
  for (const it of index.items) it.image = String(it.image2 || it.image).replace(/w=\d+&h=\d+/, 'w=600&h=600');
  return index;
}

function search(index, q, limit = 4) {
  const r = hSearch(index, q, limit);
  for (const p of r.results || []) { p.full = String(p.title); p.title = String(p.title).slice(0, 90); }
  return r;
}

module.exports = { shapeRow, buildIndex, search, LW_RULES };
