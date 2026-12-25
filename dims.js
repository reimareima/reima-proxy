// ─────────────────────────────────────────────────────────────────────
//  SIZES
//  Reads measurements from a shopper's words ("Nachttisch 65 cm hoch",
//  "Kleiderschrank ca. 200 cm breit und 210 cm hoch", "Esstisch rund 100cm")
//  and from product titles / descriptions ("B/H/T: 200/210/60 cm", "Ø 80 cm",
//  "Höhe: 65 cm", "160x230 cm"). Everything in cm.
//
//  A size: { h, w, d, dia, pair: [a, b], any: [n] }
//    h height · w width · d depth · dia diameter
//    pair: "160x230" without letters (width x length, bed 180x200 …), order unknown
//    any: a lone "80 cm" from a shopper without saying which side
// ─────────────────────────────────────────────────────────────────────

const AX = { b: 'w', breite: 'w', breit: 'w', h: 'h', hohe: 'h', hoch: 'h', t: 'd', tiefe: 'd', tief: 'd', l: 'w', lange: 'w', lang: 'w', d: 'dia', durchmesser: 'dia', o: 'dia' };

function prep(s) {
  return String(s || '').toLowerCase()
    .replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
    .replace(/ø|⌀/g, ' o ')
    .replace(/(\d),(\d)/g, '$1.$2')
    .replace(/\s+/g, ' ');
}
// number + unit -> cm (no unit: cm, but only plausible furniture sizes)
function cm(num, unit) {
  let n = parseFloat(num);
  if (!isFinite(n)) return 0;
  if (unit === 'mm') n /= 10;
  else if (unit === 'm') n *= 100;
  return n >= 2 && n <= 600 ? Math.round(n) : 0;
}
const NUM = '(\\d{1,4}(?:\\.\\d{1,2})?)';
const UNIT = '\\s*(mm|cm|m)?\\b';

function parseSize(text, { shopper = false } = {}) {
  const s = prep(text);
  const out = {};
  const set = (k, v) => { if (v && out[k] == null) out[k] = v; };
  let m;

  // "B/H/T: 200/210/60 cm", "BxHxT 200x210x60", "B x H x T: 200 x 210 x 60 cm", "(B x T x H) 120 x 60 x 75"
  const seq = new RegExp(`\\b([bhtl])\\s*[x/×*]\\s*([bhtl])(?:\\s*[x/×*]\\s*([bhtl]))?\\s*\\)?\\s*(?:\\(cm\\))?\\s*[:=]?\\s*(?:ca\\.?\\s*)?${NUM}\\s*(?:cm)?\\s*[x/×*]\\s*${NUM}(?:\\s*(?:cm)?\\s*[x/×*]\\s*${NUM})?${UNIT}`, 'g');
  while ((m = seq.exec(s))) {
    const axes = [m[1], m[2], m[3]].filter(Boolean), nums = [m[4], m[5], m[6]].filter(Boolean), unit = m[7] || 'cm';
    axes.forEach((a, i) => nums[i] && set(AX[a], cm(nums[i], unit)));
  }
  // "Breite: 200 cm", "Höhe ca. 65 cm", "H 65 cm", "Ø 80 cm", "Durchmesser 80"
  const lead = new RegExp(`(?:^|[\\s(,;/])(breite|hohe|tiefe|lange|durchmesser|o|b|h|t|l)\\s*[:=]?\\s*(?:ca\\.?|etwa|von)?\\s*${NUM}${UNIT}`, 'g');
  while ((m = lead.exec(s))) {
    const k = m[1];
    // single letters only with a unit or a colon (so "B 2" in a model name does not count)
    if (k.length === 1 && k !== 'o' && !m[3] && !/[:=]/.test(m[0])) continue;
    set(AX[k], cm(m[2], m[3] || 'cm'));
  }
  // "65 cm hoch", "200cm breit", "40 cm tief", "80 cm Durchmesser"
  const trail = new RegExp(`${NUM}\\s*(mm|cm|m)\\s*(hoch|breit|tief|lang|durchmesser|hohe|breite|tiefe|lange)\\b`, 'g');
  while ((m = trail.exec(s))) set(AX[m[3]], cm(m[1], m[2]));
  // "160x230 cm", "180 x 200", "120x60x75 cm" without letters
  if (out.w == null && out.h == null && out.d == null) {
    const pair = new RegExp(`(?:^|[^\\d.])${NUM}\\s*(?:cm)?\\s*[x×*]\\s*${NUM}(?:\\s*(?:cm)?\\s*[x×*]\\s*${NUM})?${UNIT}`);
    if ((m = pair.exec(s))) {
      const unit = m[4] || 'cm';
      const ns = [m[1], m[2], m[3]].filter(Boolean).map(n => cm(n, unit)).filter(Boolean);
      if (ns.length >= 2) out.pair = ns;
    }
  }
  // shopper: "rund 100cm" -> diameter; a lone "80 cm" -> some side
  if (out.h == null && out.w == null && out.d == null && out.dia == null && !out.pair) {
    const lone = new RegExp(`${NUM}\\s*(mm|cm|m)\\b`, 'g');
    const ns = [];
    while ((m = lone.exec(s))) { const v = cm(m[1], m[2]); if (v) ns.push(v); }
    if (ns.length === 1 && /\brund|kreis|\bo\b/.test(s)) out.dia = ns[0];
    else if (shopper && ns.length) out.any = ns.slice(0, 3);
  }
  return Object.keys(out).length ? out : null;
}

const NAMES = { h: 'hoch', w: 'breit', d: 'tief', dia: 'Durchmesser' };
// short German text for prompts and notes: "65 cm hoch, 200 cm breit"
function describe(sz) {
  if (!sz) return '';
  const parts = [];
  for (const k of ['w', 'h', 'd']) if (sz[k]) parts.push(`${sz[k]} cm ${NAMES[k]}`);
  if (sz.dia) parts.push(`Ø ${sz.dia} cm`);
  if (sz.pair) parts.push(sz.pair.join(' x ') + ' cm');
  if (sz.any) parts.push(sz.any.join(' / ') + ' cm');
  return parts.join(', ');
}

// Does a product's size fit the wanted one?
//  'fit'     every wanted side the product states is close
//  'off'     at least one stated side is clearly different
//  'unknown' the product states none of the wanted sides
const near = (want, have, loose) => Math.abs(want - have) <= Math.max(loose ? 7 : 5, want * (loose ? 0.12 : 0.08));
function compare(want, have) {
  if (!want || !have) return 'unknown';
  const all = ['h', 'w', 'd', 'dia'].map(k => have[k]).concat(have.pair || []).filter(Boolean);
  let checked = 0, good = 0, bad = 0;
  const check = (w, list) => { if (!w || !list.length) return; checked++; if (list.some(v => near(w, v))) good++; else if (!list.some(v => near(w, v, true))) bad++; };
  for (const k of ['h', 'w', 'd', 'dia']) {
    if (!want[k]) continue;
    // a stated side is compared with that side; "160x230" with either number;
    // a table's "Ø 80" also answers "80 cm breit"
    const list = have[k] ? [have[k]] : have.pair ? have.pair : (k === 'w' && have.dia) ? [have.dia] : (k === 'dia' && have.w) ? [have.w] : [];
    check(want[k], list);
  }
  // "180x200" against "140x200": side by side, smallest with smallest
  if (want.pair && have.pair && have.pair.length === want.pair.length) {
    const a = [...want.pair].sort((x, y) => x - y), b = [...have.pair].sort((x, y) => x - y);
    a.forEach((v, i) => check(v, [b[i]]));
  } else for (const pairVal of want.pair || []) check(pairVal, all);
  for (const v of want.any || []) check(v, all);
  if (!checked) return 'unknown';
  if (bad) return 'off';
  return good === checked ? 'fit' : 'unknown';
}

module.exports = { parseSize, describe, compare };

// A feed row's size as short text, worked out while the feed streams in, so
// long descriptions need not be kept: "200 cm breit, 210 cm hoch, 60 cm tief"
function sizeText(r) {
  return describe(parseSize(`${r.product_name || ''} ${String(r.description || '').slice(0, 3000)}`));
}
module.exports.sizeText = sizeText;
