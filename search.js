// ─────────────────────────────────────────────────────────────────────
//  FAINDZ SEARCH
//  Someone describes a piece ("weißes Bouclé-Sofa unter 800 €"), pastes a
//  link from any shop, or uploads a photo (screenshot from Instagram,
//  Pinterest, a hotel ...). We find look-alike pieces in our partner feeds.
//
//  1. Understand: Gemini reads the text / photo / page and writes feed-style
//     search phrases ("Sofa 3-Sitzer Bouclé weiß"), colour, material, budget.
//  2. Candidates: the phrases run through the partner feeds (words only).
//  3. Rank: Gemini looks at every candidate photo and scores how well it
//     matches the photo (or the description). Best first.
//
//  POST /search { text?, url?, image? (base64 JPEG ≤ ~1 MB) }
//  →  { query: { title, summary }, source?: { title, image }, results: [...], weak }
// ─────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { model, smallImage, fetchImage, geminiCall } = require('./similar');
const { parseSize, describe: describeSize, compare: compareSize } = require('./dims');

const DAY_CAP = 1500;                     // searches per day (cost guard)
const day = { count: 0, resetAt: 0 };
const cache = new Map();                  // input hash -> answer (last 300)
const pages = new Map();                  // "Mehr anzeigen": token -> { next, at } (last 200, 30 min)

// Which shops carry which kind of piece
const SHOPS_FOR = {
  teppich: ['teppichde', 'rugvista', 'otto', 'ikea'],
  leuchte: ['otto', 'lampenwelt', 'ikea', 'hoeffner', 'casamoro'],
  deko: ['otto', 'ikea', 'casamoro', 'hoeffner'],
  textil: ['otto', 'ikea', 'hoeffner', 'casamoro'],
  moebel: ['otto', 'ikea', 'hoeffner'],
};
// All shops on equal terms: the same number of candidates each, and the
// order below never decides; the best match (words, then picture) wins.
const PER_SHOP = { otto: 12, ikea: 12, hoeffner: 12, lampenwelt: 12, casamoro: 12, teppichde: 12, rugvista: 12 };
const MAX_CANDIDATES = 24;
// A neutral tie-breaker (hash of the link): never the shop
const coin = l => { let h = 0; for (let i = 0; i < l.length; i++) h = (h * 31 + l.charCodeAt(i)) | 0; return h; };
// Same score: the shops take turns (1st of each shop, then 2nd …), so no
// shop is always on top just because its pieces came first in the pool
function fairSort(list) {
  const turn = new Map(), seen = new Map();
  [...list].sort((a, b) => (b.score - a.score) || (coin(a.link) - coin(b.link))).forEach(p => {
    const k = `${p.score}|${p.shop}`; seen.set(k, (seen.get(k) || 0) + 1); turn.set(p, seen.get(k));
  });
  return list.sort((a, b) => (b.score - a.score) || (turn.get(a) - turn.get(b)) || (coin(a.link) - coin(b.link)));
}
const RANK_BATCH = 8;                     // pictures per Gemini scoring call (run in parallel)
const WIDEN_BELOW = 8;                    // fewer good finds than this: a second, wider round

// ── Reading a link safely (no requests into private networks) ─────────
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:');
}
async function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  if (u.port && !['80', '443'].includes(u.port)) return null;
  const host = u.hostname;
  if (!host.includes('.') || /\.(internal|local|localhost)$/i.test(host) || net.isIP(host)) return null;
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some(a => privateIp(a.address))) return null;
  } catch { return null; }
  return u;
}
// ── Rules of the linked sites: robots.txt and the TDM reservation ──────
// We introduce ourselves honestly and read a page (or its picture) only when
// the site allows it. A site that reserves text and data mining (TDMRep
// header or meta tag) is not analysed either. When in doubt: do not read.
const BOT_NAME = 'FaindzBot';
const BOT_UA = 'Mozilla/5.0 (compatible; FaindzBot/1.0; +https://www.faindz.de/datenschutz.html)';
const robotsCache = new Map();          // origin -> { rules, at }
const ROBOTS_TTL = 24 * 3600_000;

function parseRobots(txt) {
  // groups of user-agents with their allow/disallow lines
  const groups = []; let cur = null, lastWasAgent = false;
  for (let line of String(txt).split(/\r?\n/)) {
    line = line.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase()); lastWasAgent = true;
    } else if ((key === 'allow' || key === 'disallow') && cur) {
      cur.rules.push({ allow: key === 'allow', path: val }); lastWasAgent = false;
    } else lastWasAgent = false;
  }
  const mine = groups.filter(g => g.agents.some(a => a && BOT_NAME.toLowerCase().startsWith(a.replace(/\*$/, '')) && a !== '*'));
  const chosen = mine.length ? mine : groups.filter(g => g.agents.includes('*'));
  return chosen.flatMap(g => g.rules);
}
function robotsAllows(rules, pathAndQuery) {
  let best = null;
  for (const r of rules) {
    if (!r.path) { if (!r.allow) continue; }   // "Disallow:" (empty) allows everything
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (!re.test(pathAndQuery)) continue;
    const len = r.path.length;
    if (!best || len > best.len || (len === best.len && r.allow)) best = { len, allow: r.allow };
  }
  return best ? best.allow : true;
}
async function robotsOk(raw) {
  let u; try { u = new URL(raw); } catch { return false; }
  const hit = robotsCache.get(u.origin);
  let rules;
  if (hit && Date.now() - hit.at < ROBOTS_TTL) rules = hit.rules;
  else {
    const r = await safeFetch(u.origin + '/robots.txt', 'text/plain,*/*', 300_000, true);
    if (!r) rules = null;                                    // unreachable: do not read
    else if (r.status >= 500) rules = null;                  // server error: do not read (as Google does)
    else if (r.status >= 400 || !r.buf) rules = [];          // no robots.txt: allowed
    else rules = parseRobots(r.buf.toString('utf8'));
    robotsCache.set(u.origin, { rules, at: Date.now() });
    if (robotsCache.size > 500) robotsCache.delete(robotsCache.keys().next().value);
  }
  if (rules === null) return false;
  return robotsAllows(rules, u.pathname + u.search);
}
function tdmReserved(headers, html) {
  const h = headers && (headers.get && headers.get('tdm-reservation'));
  if (h && String(h).trim() === '1') return true;
  if (html && /<meta[^>]+name=["']tdm-reservation["'][^>]+content=["']1["']/i.test(html)) return true;
  return false;
}

async function safeFetch(raw, accept, maxBytes, any) {
  let url = raw;
  for (let hop = 0; hop < 4; hop++) {
    const u = await checkUrl(url);
    if (!u) return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 7000);
    try {
      const r = await fetch(u, {
        redirect: 'manual', signal: ctrl.signal,
        headers: {
          'User-Agent': BOT_UA,
          Accept: accept, 'Accept-Language': 'de-DE,de;q=0.9,en;q=0.6',
        },
      });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { url = new URL(r.headers.get('location'), u).href; continue; }
      if (!r.ok) return { status: r.status };
      const headers = r.headers;
      const reader = r.body.getReader();
      const chunks = []; let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) { try { ctrl.abort(); } catch {} break; }
        chunks.push(value);
      }
      return { status: r.status, headers, type: (r.headers.get('content-type') || '').split(';')[0], buf: Buffer.concat(chunks), url: u.href };
    } catch { return null; } finally { clearTimeout(t); }
  }
  return null;
}
const decode = s => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
function meta(html, names) {
  for (const n of names) {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${n}["'][^>]*>`, 'i');
    const tag = html.match(re);
    if (tag) { const c = tag[0].match(/content=["']([^"']*)["']/i); if (c && c[1]) return decode(c[1]); }
  }
  return '';
}
function slugWords(u) {
  try {
    const path = decodeURIComponent(new URL(u).pathname);
    return path.split('/').filter(Boolean).map(s => s.replace(/\.(html?|php)$/, '').replace(/[-_]+/g, ' ').replace(/\b[a-z]*\d{4,}[a-z\d]*\b/gi, '').trim())
      .filter(s => /[a-zäöü]{3}/i.test(s)).slice(-2).join(' · ').slice(0, 160);
  } catch { return ''; }
}
async function readPage(raw) {
  const out = { title: '', image: '', price: '', hint: slugWords(raw), blocked: false };
  if (!(await robotsOk(raw))) { out.blocked = true; out.why = 'robots'; return out; }
  const r = await safeFetch(raw, 'text/html,application/xhtml+xml', 1_800_000);
  if (!r || !r.buf) { out.blocked = true; return out; }
  if (!/html/.test(r.type)) { out.blocked = true; return out; }
  const html = r.buf.toString('utf8');
  if (tdmReserved(r.headers, html)) { out.blocked = true; out.why = 'tdm'; return out; }
  out.title = meta(html, ['og:title', 'twitter:title']) || decode((html.match(/<title[^>]*>([^<]{3,200})<\/title>/i) || [])[1]);
  let img = meta(html, ['og:image', 'og:image:secure_url', 'twitter:image']);
  out.price = meta(html, ['product:price:amount', 'og:price:amount']);
  // JSON-LD product data (name, image, price) where shops provide it
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1]);
      const list = [].concat(data, data['@graph'] || []);
      const p = list.find(x => x && /Product/i.test(String(x['@type'])));
      if (!p) continue;
      out.title = out.title || decode(p.name);
      if (!img) img = [].concat(p.image || [])[0];
      if (img && typeof img === 'object') img = img.url || img.contentUrl || '';
      const offer = [].concat(p.offers || [])[0] || {};
      out.price = out.price || String(offer.price || offer.lowPrice || '');
      break;
    } catch {}
  }
  if (img) { try { out.image = new URL(img, r.url).href; } catch {} }
  if (!out.title && !out.image) out.blocked = true;
  return out;
}
async function imageFromUrl(u) {
  if (!(await robotsOk(u))) return null;
  const r = await safeFetch(u, 'image/jpeg,image/png,image/webp,image/*', 1_500_000);
  if (r && tdmReserved(r.headers)) return null;
  if (!r || !r.buf || !/^image\/(jpeg|png|webp)$/.test(r.type)) return null;
  return { mime_type: r.type, data: r.buf.toString('base64') };
}

// ── Gemini helpers ────────────────────────────────────────────────────
async function gemini(apiKey, parts) {
  const data = await geminiCall(apiKey, parts);
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
  return JSON.parse(text);
}

const UNDERSTAND = `You are the search brain of Faindz, a German interior shop search. Our partner shops are OTTO, Höffner (furniture), Casa Moro (oriental lamps and decor), teppich.de and Rugvista (rugs).
Work out the ONE piece of furniture, lighting, rug, textile or decor the shopper is looking for, from their words, a photo and/or a product page. If the photo shows a whole room, pick the piece their words point to, otherwise the most striking piece.

Answer only with JSON:
{
 "title": "short German name of what they look for, 2 to 5 words, e.g. \\"Weißes Bouclé-Sofa\\"",
 "group": "moebel | leuchte | teppich | textil | deko",
 "queries": ["2 or 3 German search phrases written like shop product titles, most specific first. Use the words shops use: a cupboard or Schrankwand with sliding doors is a \"Schwebetürenschrank\" (write that as one phrase, plus one \"Wohnwand\" phrase if it could be a living-room unit), with hinged doors a \"Drehtürenschrank\"; a sofa for 4 or more is a \"Sofa 4-Sitzer\" or \"Big-Sofa\". ALWAYS start with the German product type noun (Sofa, Ecksofa, Sessel, Stuhl, Esstisch, Couchtisch, Beistelltisch, Sideboard, Kommode, Regal, Bett, Hängeleuchte, Stehleuchte, Tischleuchte, Teppich, Vorhang, Kissen, Plaid, Spiegel, Vase, Laterne, Pouf, ...), then shape/size, material, colour. E.g. \\"Sofa 3-Sitzer Bouclé weiß\\", \\"Sofa Bouclé creme\\", \\"Sofa weiß\\""],
 "material": "main material in German or empty",
 "colour": "main colour in German or empty",
 "price": "typical price range for the look in euros like \\"400–900 €\\" or empty",
 "maxPrice": null or the shopper's own budget limit in euros as a number,
 "size": {"h": null, "w": null, "d": null, "dia": null} the measurements the shopper asks for in cm (h height, w width or length, d depth, dia diameter), null where not given; a bed or rug "180x200" is {"w": 180, "d": 200},
 "minPrice": null or the shopper's own lower price limit in euros as a number (e.g. "über 2000 €", "ab 500 €", "nicht unter 1000"),
 "summary": "one short German sentence: what we are looking for, e.g. \\"Ein weißes Bouclé-Sofa mit runden Formen, bis 800 €.\\"",
 "ok": true, or false if it is not something for the home (then leave the rest empty)
}`;

function rankPrompt(q, n, withPhoto, wish) {
  const want = [q.title, q.colour, q.material].filter(Boolean).join(', ');
  return (withPhoto
    ? `Picture 1 shows the piece the shopper wants (${want}).${wish ? ` Their words: "${wish}".` : ''}
Pictures 2 to ${n + 1} are shop photos of candidate products C1 to C${n} (title and price next to each).
Rate how close each candidate looks to the wanted piece${q.sizeText ? ` (it should measure ${q.sizeText}; a candidate whose stated size is clearly different is at most 4)` : ''}: overall shape and silhouette, colour, material and texture, details such as legs, arms, tufting, shade shape, pattern.
Picture 1 is often a phone photo taken by the shopper: dark, against the light, at an angle, with a colour cast. Judge the piece itself, not the photo: ignore lighting, exposure, shadows, angle and photo quality, and compare colours as they would look in daylight. Shop photos are bright studio shots on white; that difference alone must never lower the score.`
    : `The shopper is looking for: ${q.summary || want}.${wish ? ` Their words: "${wish}".` : ''}
Pictures 1 to ${n} are shop photos of candidate products C1 to C${n} (title and price next to each).
Rate how well each candidate fits what they asked for: the right kind of product, colour, material, shape and style${q.sizeText ? `, and the size: ${q.sizeText} (a candidate whose stated size is clearly different is at most 4)` : ''}${q.maxPrice ? `, and the budget of ${q.maxPrice} €` : ''}${q.minPrice ? `, and a price of at least ${q.minPrice} €` : ''}.`) + `
10 = exactly that. 8 = very close, the shopper would happily buy it. 6 = similar look with small differences (a slightly different shade, other legs or cushions). 5 = same kind of product but a clearly different look. 3 = only the same product type. 0 = a different product or an unusable photo.
Be strict: a different silhouette or a clearly different colour is at most 5. Lightness counts as colour: a light grey, greige or beige piece and a dark grey or anthracite one are different colours, and so are cream and brown; a smooth fabric and a bouclé or cord fabric are different materials.
Answer only with JSON: {"scores": [{"id": "C1", "score": 0}]}`;
}

// ── The search itself ─────────────────────────────────────────────────
// "vier Sitzer", "4 Sitzer", "Viersitzer", "4-sitzer" all mean the same: one spelling
// (so the same wish gives the same answer and hits the same cache entry)
const SEATS = { zwei: 2, drei: 3, vier: 4, fuenf: 5, 'fünf': 5, sechs: 6 };
function seats(s) {
  return String(s || '')
    .replace(/\b(zwei|drei|vier|fünf|fuenf|sechs)[\s-]?sitzer\b/gi, (_, n) => `${SEATS[n.toLowerCase()]}-Sitzer`)
    .replace(/\b(\d)(?:\s*-\s*|\s+)?sitzer\b/gi, '$1-Sitzer');
}

// Each answer gets its own "Mehr anzeigen" pager, also when it comes from the cache,
// so a reload or a second visitor never continues someone else's pages.
function withPager(o) {
  if (!o || !o.pager) return o;
  const { pager, ...rest } = o;
  return { ...rest, more: pager() };
}

async function search(body, FEEDS, apiKey) {
  // Next page of an earlier search ("Mehr anzeigen")
  if (body && body.more) {
    const st = pages.get(String(body.more));
    if (!st || Date.now() - st.at > 30 * 60_000) return { results: [], more: null };
    st.at = Date.now();
    return st.next();
  }
  const text = seats(String(body?.text || '').trim().replace(/\s+/g, ' ')).slice(0, 300);
  const urlIn = String(body?.url || '').trim().slice(0, 1000);
  let b64 = String(body?.image || '').replace(/^data:image\/\w+;base64,/, '');
  // "Mehr wie das hier": the photo of one of our own results (partner shops only)
  let likeMime = '';
  const like = body && body.like && typeof body.like === 'object' ? body.like : null;
  if (like && !b64) {
    const u = String(like.image || '').slice(0, 600);
    if (/^https:\/\/([\w-]+\.)*(otto\.de|ikea\.com|hoeffner\.de|rugvista\.net|teppich\.de|casa-moro\.de|productserve\.com|awin1\.com|shopify\.com)\//.test(u)) {
      const img = await fetchImage(u);
      if (img) { b64 = img.data; likeMime = img.mime_type; }
    }
    if (!b64) return { error: 'empty' };
  }
  if (b64.length > 1_600_000) return { error: 'image too big' };
  if (!text && !urlIn && !b64) return { error: 'empty' };

  const key = crypto.createHash('sha1').update(`${text.toLowerCase()}|${urlIn}|${b64.length ? crypto.createHash('sha1').update(b64).digest('hex') : ''}`).digest('hex');
  if (false && cache.has(key)) return withPager(cache.get(key));   // QA branch: never from the cache

  const now = Date.now();
  if (day.resetAt <= now) { day.count = 0; day.resetAt = now + 24 * 3600_000; }
  if (day.count >= DAY_CAP) return { error: 'busy' };
  day.count++;

  // Inputs: the shopper's photo, or the product photo of the linked page
  let photo = b64 ? { mime_type: likeMime || 'image/jpeg', data: b64 } : null;
  let source = null;
  if (urlIn) {
    const page = await readPage(urlIn);
    source = { title: page.title.slice(0, 140), image: page.image, price: page.price, host: (() => { try { return new URL(urlIn).hostname.replace(/^www\./, ''); } catch { return ''; } })() };
    if (!photo && page.image) photo = await imageFromUrl(page.image);
    if (!page.title && !photo && !page.hint && !text) return { error: 'link', source };
    source.blocked = page.blocked;
    source.hint = page.hint;
  }

  // 1. Understand
  const parts = [{ text: UNDERSTAND }];
  if (text) parts.push({ text: `Shopper's words: "${text}"` });
  if (source) parts.push({ text: `Product page: ${source.host}. Title: "${source.title || '(could not read)'}". Address words: "${source.hint || ''}". Price on the page: ${source.price || 'unknown'}.` });
  if (photo) parts.push({ text: 'Photo:' }, { inline_data: photo });
  const q = await gemini(apiKey, parts);
  if (q.ok === false || !Array.isArray(q.queries) || !q.queries.length) {
    const out = { query: { title: '', summary: '' }, source, results: [], notHome: true };
    cache.set(key, out);
    return out;
  }
  // Safety net: a cupboard with sliding doors is called "Schwebetürenschrank" in the shops
  const wish = `${text} ${q.title || ''} ${q.queries.join(' ')}`.toLowerCase();
  if (/schiebet|schwebet/.test(wish) && /schrank/.test(wish) && !q.queries.some(x => /^schwebetürenschrank/i.test(x))) {
    q.queries = [`Schwebetürenschrank ${q.colour || ''}`.trim(), ...q.queries].slice(0, 3);
    if (q.group !== 'moebel') q.group = 'moebel';
  }
  q.title = String(q.title || '').slice(0, 60);
  q.summary = String(q.summary || '').slice(0, 200);
  const maxPrice = Number(q.maxPrice) > 0 ? Number(q.maxPrice) : 0;
  q.maxPrice = maxPrice || null;
  const minPrice = Number(q.minPrice) > 0 && !(maxPrice && Number(q.minPrice) >= maxPrice) ? Number(q.minPrice) : 0;
  q.minPrice = minPrice || null;
  const pm = String(q.price || '').replace(/\./g, '').match(/(\d+)\D+(\d+)/);
  // Size: from the shopper's own words first, the AI's reading fills gaps
  const wantSize = (() => {
    const own = parseSize(text, { shopper: true }) || {};
    const ai = q.size && typeof q.size === 'object' ? q.size : {};
    const ok = v => (Number(v) >= 2 && Number(v) <= 600 ? Math.round(Number(v)) : null);
    const sz = { ...own };
    if (!sz.pair && !sz.any) for (const k of ['h', 'w', 'd', 'dia']) if (sz[k] == null && ok(ai[k])) sz[k] = ok(ai[k]);
    for (const k of Object.keys(sz)) if (sz[k] == null) delete sz[k];
    return Object.keys(sz).length ? sz : null;
  })();
  q.sizeText = describeSize(wantSize);

  // 2. Candidates from the feeds. The feed search knows product types and
  // colours; the describing words ("Bouclé", "geschwungen", "Messing") it
  // treats loosely, so a wide pool is re-ranked by how many of them a title has.
  const shops = SHOPS_FOR[q.group] || SHOPS_FOR.moebel;
  const norm = w => w.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss');
  const stem = w => (w.length > 5 ? w.replace(/(en|er|es|e|n|s)$/, '') : w);
  const words = str => norm(seats(str)).replace(/(\d)(?:[,.](\d))?-sitzer/g, '$1$2sitzer').split(/[^a-z0-9]+/).filter(w => w.length > 2 && !/^(und|mit|fur|aus|der|die|das|ein|eine|von|cm|x)$/.test(w)).map(stem);
  const weights = new Map();
  q.queries.slice(0, 3).forEach((phrase, i) => words(phrase).forEach(w => weights.set(w, Math.max(weights.get(w) || 0, i === 0 ? 2 : 1))));
  [q.material, q.colour].filter(Boolean).forEach(x => words(x).forEach(w => weights.set(w, Math.max(weights.get(w) || 0, 2))));
  // Shops name a colour many ways: a "braun" search also counts cognac, mokka …
  const SHADES = { braun: 'cognac mokka schoko karamell caramel kastanie walnuss nussbaum espresso tabak whisky camel', grun: 'oliv salbei tannengrun moosgrun smaragd khaki', blau: 'navy marine petrol taubenblau', grau: 'steingrau hellgrau silbergrau', rot: 'bordeaux weinrot', gelb: 'senf ocker curry', beig: 'sand taupe greige hafer', weiss: 'creme ecru elfenbein', rosa: 'altrosa rose puder pink', creme: 'ecru elfenbein wollweiss offwhite', schwarz: 'anthrazit graphit', orang: 'terrakotta terracotta rost apricot', lila: 'violett flieder lavendel aubergine mauve', turkis: 'petrol mint', gold: 'messing', silber: 'chrom edelstahl', pink: 'magenta rosa' };
  // dark greys only when a dark grey is wanted ("grau" alone means the light shades)
  if (/dunkelgrau|anthrazit|graphit/.test(norm(q.colour || ''))) ['anthrazit', 'graphit', 'dunkelgrau'].forEach(w => { if (!weights.has(w)) weights.set(w, 2); });
  words(q.colour || '').forEach(c => Object.entries(SHADES).forEach(([k, v]) => { if (c.startsWith(k)) words(v).forEach(w => { if (!weights.has(w)) weights.set(w, 2); }); }));
  const lex = p => {
    const t = ' ' + words(`${p.full || p.title} ${p.colour || ''}`).join(' ') + ' ';
    let sc = 0;
    for (const [w, wt] of weights) if (t.includes(' ' + w) ) sc += wt;
    return sc;
  };
  // A budget ("unter 300 €") is searched as a price range in the feeds, so the
  // pool is filled with pieces the shopper can afford (before, the pool held
  // typical-priced pieces and most of them fell out at the budget filter).
  const budget = maxPrice || minPrice;
  const priceHint = maxPrice ? `${minPrice || Math.round(maxPrice * 0.35)}–${maxPrice} €` : minPrice ? `${minPrice}–${minPrice * 4} €` : (q.price || '');
  const seen = new Set(like && like.link ? [String(like.link)] : []);
  const gather = (phrases, perShop, win = { max: maxPrice, min: minPrice, hint: priceHint }, seenSet = seen) => {
    const cands = [];
    for (const shop of shops) {
      const feed = FEEDS[shop];
      if (!feed) continue;
      const pool = new Map();
      for (const phrase of phrases) {
        const r = (feed.searchMany([{ text: String(phrase).slice(0, 160), alt: q.title, material: q.material || '', price: win.hint, maxPrice: win.max, minPrice: win.min }], budget ? 200 : 80) || [])[0];
        for (const p of (r && r.results) || []) if (p.link && p.image && !pool.has(p.link) && !seenSet.has(p.link)) pool.set(p.link, p);
      }
      const seenModel = new Set();
      const list = [...pool.values()]
        .filter(p => !(win.max && p.price > win.max * 1.05) && !(win.min && p.price < win.min * 0.95))
        // a stated size that fits moves a piece up the pool, a clearly different one down
        .map(p => ({ p, lex: lex(p) + (wantSize ? ({ fit: 3, off: -3 }[compareSize(wantSize, p.dims || parseSize(p.full || p.title))] || 0) : 0) }))
        .sort((a, b) => b.lex - a.lex)
        .filter(({ p }) => { const base = String(p.title).split(/,\s/)[0].toLowerCase(); if (seenModel.has(base)) return false; seenModel.add(base); return true; })
        .slice(0, perShop(shop));
      for (const { p, lex: l } of list) cands.push({ shop, lex: l, title: p.title, price: p.price, oldPrice: p.oldPrice || 0, image: p.image, image2: p.image2, link: p.link, dims: p.dims || (wantSize ? parseSize(p.full || p.title) : null) || undefined });
    }
    // Every shop gets the same share of the pool: its 1st best, then every
    // shop's 2nd best … Word matches only order a shop's own list: OTTO's
    // long titles repeat the product words and would otherwise fill the
    // pool before IKEA's short ones ("SANDSBERG Tisch") get a place.
    const rank = new Map();
    cands.forEach(c => { const k = c.shop; rank.set(k, (rank.get(k) || 0) + 1); c.n = rank.get(k); });
    const mixed = cands.sort((a, b) => (a.n - b.n) || (coin(a.link) - coin(b.link))).slice(0, MAX_CANDIDATES);
    mixed.forEach(c => seenSet.add(c.link));
    return mixed;
  };
  const mixed = gather(q.queries.slice(0, 3), shop => PER_SHOP[shop] || 6);

  const query = { title: q.title, summary: q.summary, maxPrice: q.maxPrice, minPrice: q.minPrice, size: q.sizeText || undefined };
  if (!mixed.length) {
    const out = { query, source: source && { host: source.host }, limited: !!(source && source.blocked), results: [], weak: true };
    cache.set(key, out);
    return out;
  }

  // 3. Rank by picture
  // Pictures are scored in small batches at the same time (faster than one
  // big call with 24 pictures; each batch gets the same instructions).
  const T = { start: now };
  // A wanted size counts where the product states it: clearly different -> out of the
  // good finds (at most 4), matching -> a small plus. Pieces without a stated size
  // keep their score (the note asks to check the size at the shop).
  const sizeAdjust = p => {
    if (!wantSize) return p;
    const fit = compareSize(wantSize, p.dims);
    p.size = fit;
    if (fit === 'off') p.score = Math.min(p.score, 4);
    else if (fit === 'fit') p.score = Math.min(10, p.score + 1);
    return p;
  };
  const rankBatch = async batch => {
    try {
      const rp = [{ text: rankPrompt(q, batch.length, !!photo, text) }];
      if (photo) rp.push({ inline_data: photo });
      batch.forEach((x, i) => rp.push({ text: `C${i + 1}: ${x.p.title}${x.p.price ? `, ${x.p.price} €` : ''}${wantSize && x.p.dims ? `, Maße: ${describeSize(x.p.dims)}` : ''}` }, { inline_data: x.img }));
      const out = await gemini(apiKey, rp);
      const score = new Map((out.scores || []).map(s => [String(s.id), Number(s.score) || 0]));
      return batch.map((x, i) => sizeAdjust({ ...x.p, score: score.get(`C${i + 1}`) || 0 }));
    } catch (err) {
      console.error('[search] rank failed:', err.message);
      return batch.map((x, i) => sizeAdjust({ ...x.p, score: 5 - i * 0.01 }));
    }
  };
  const rankList = async list => {
    const imgs = await Promise.all(list.map(p => fetchImage(smallImage(p.image)).then(x => x || (p.image2 ? fetchImage(p.image2) : null))));
    const usable = list.map((p, i) => ({ p, img: imgs[i] })).filter(x => x.img);
    if (!usable.length) return [];
    const batches = [];
    for (let i = 0; i < usable.length; i += RANK_BATCH) batches.push(usable.slice(i, i + RANK_BATCH));
    return (await Promise.all(batches.map(rankBatch))).flat();
  };
  T.understood = Date.now() - now;
  let scored = await rankList(mixed);
  T.ranked = Date.now() - now;
  // 4. Too few good finds? Two extra rounds, at the same time:
  //  a) wider: the plain product type in the wanted colour / material
  //  b) with a budget: the right piece a bit above it (up to +60 %),
  //     clearly marked, instead of filling up with the wrong colour or size.
  let round2 = 0, over = [];
  if (scored.filter(p => p.score >= 6).length < WIDEN_BELOW) {
    const type = String(q.queries[0] || q.title).split(/\s+/)[0];
    const wide = [...new Set([q.colour ? `${type} ${q.colour}` : '', q.material ? `${type} ${q.material}` : '', type, q.title].filter(Boolean))].slice(0, 3);
    const moreA = gather(wide, shop => Math.ceil((PER_SHOP[shop] || 6) * 0.8));
    const top = Math.round((maxPrice || 0) * 1.6);
    const moreB = maxPrice && scored.filter(p => p.score >= 6).length < 4 ? gather(q.queries.slice(0, 3), shop => PER_SHOP[shop] || 6, { max: top, min: Math.round(maxPrice * 1.05), hint: `${maxPrice}–${top} €` }) : [];
    const [sA, sB] = await Promise.all([moreA.length ? rankList(moreA) : [], moreB.length ? rankList(moreB) : []]);
    round2 = sA.filter(p => p.score >= 6).length;
    scored = scored.concat(sA);
    if (scored.filter(p => p.score >= 6).length < 4) over = sB.filter(p => p.score >= 6).map(p => ({ ...p, over: true }));
    fairSort(over);
    T.extra = Date.now() - now;
  }
  fairSort(scored);
  const good = scored.filter(p => p.score >= 6);
  const nearly = scored.filter(p => p.score >= 5);
  // Close matches first. Fillers only when there are few, and only near
  // misses (5 = same kind, a bit different): a wrong colour or size (3-4)
  // looks like a broken search, so those only show when nothing else exists.
  const fill = scored.filter(p => p.score < 6 && p.score >= (good.length || over.length ? 5 : 4));
  const want = good.length + over.length;
  const list = good.concat(over.slice(0, 8), fill.slice(0, Math.max(0, 6 - want)));
  const results = list.slice(0, 16)
    .map(p => ({ shop: p.shop, title: p.title, price: p.price, oldPrice: p.oldPrice > p.price ? p.oldPrice : 0, image: p.image, image2: p.image2, link: p.link, score: p.score, over: p.over || undefined, size: p.size || undefined }));
  const shownOver = results.some(p => p.over);
  const priceNote = shownOver
    ? (good.length ? `Bis ${maxPrice} € gibt es davon nur wenig.` : `Bis ${maxPrice} € haben unsere Partnershops das gerade nicht.`)
    : '';
  const sizeNote = wantSize ? (results.some(p => p.size !== 'fit')
    ? `Auf die Maße geachtet (${q.sizeText}). Nicht jeder Shop nennt Maße, bitte beim Shop prüfen.`
    : `Alle Treffer passen zu den Maßen (${q.sizeText}).`) : '';
  const note = [priceNote, sizeNote].filter(Boolean).join(' ');
  // More to browse: good finds that did not fit, then the next pieces from
  // the feeds (not seen yet), ranked the same way, 16 at a time.
  const shownLinks = new Set(results.map(p => p.link));
  const baseSeen = new Set(seen);
  const firstLeft = good.filter(p => !shownLinks.has(p.link));
  const pub = p => ({ shop: p.shop, title: p.title, price: p.price, oldPrice: p.oldPrice > p.price ? p.oldPrice : 0, image: p.image, image2: p.image2, link: p.link, score: p.score, size: p.size || undefined });
  const makePager = () => {
    const token = crypto.randomBytes(9).toString('base64url');
    const mySeen = new Set(baseSeen);
    let leftover = firstLeft.slice(), rounds = 0, done = false;
    // One page: good finds left over, topped up from the feeds. Two batches are
    // gathered and ranked at the same time, so a page needs one or two rounds.
    const compute = async () => {
      const t0 = Date.now();
      const type = String(q.queries[0] || q.title).split(/\s+/)[0];
      while (leftover.length < 16 && !done && rounds < 8) {
        const batches = [];
        for (let k = 0; k < 2; k++) {
          rounds++;
          const phrases = rounds <= 2 ? q.queries.slice(0, 3) : [...new Set([...q.queries.slice(0, 3), q.colour ? `${type} ${q.colour}` : type, q.title])];
          const batch = gather(phrases, shop => PER_SHOP[shop] || 6, undefined, mySeen);
          if (batch.length) batches.push(batch);
        }
        if (!batches.length) { done = true; break; }
        const sc = (await Promise.all(batches.map(rankList))).flat().filter(p => p.score >= 6); fairSort(sc);
        leftover = leftover.concat(sc);
        if (!sc.length) done = true;
      }
      const page = leftover.slice(0, 16);
      leftover = leftover.slice(16);
      const more = leftover.length || !done ? token : null;
      if (!more) pages.delete(token);
      console.log(`[search] mehr "${(text || 'photo').slice(0, 30)}" → +${page.length} (Runde ${rounds}) · ${Math.round((Date.now() - t0) / 100) / 10}s`);
      return { results: page.map(pub), more };
    };
    // The next page is prepared as soon as one is handed out, so the
    // following click shows it at once.
    let pending = null;
    const next = () => {
      const p = pending || compute();
      pending = null;
      return p.then(r => { if (r.more) pending = compute().catch(() => ({ results: [], more: null })); return r; });
    };
    pages.set(token, { next, at: Date.now() });
    if (pages.size > 200) pages.delete(pages.keys().next().value);
    return token;
  };
  // more pages when there are enough good finds (a few more than one page)
  const canMore = good.length >= 8 && !shownOver;
  const out = { query, source: source && { title: source.title, host: source.host }, limited: !!(source && source.blocked), results, weak: !nearly.length && !shownOver, note, more: null };
  if (body && body.debug) out.debug = { queries: q.queries, group: q.group, scored: scored.map(p => [p.shop, p.title.slice(0, 50), p.price, p.lex, p.score]) };
  if (canMore) out.pager = makePager;
  cache.set(key, out);
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  console.log(`[search] "${(text || source?.title || 'photo').slice(0, 40)}" → ${q.queries.join(' | ')} → ${mixed.length} cands (lex ${mixed.map(c => c.lex).join(',')}), ${good.length} good${round2 || scored.length > mixed.length ? ` (2. Runde +${round2})` : ''}${maxPrice ? ` ≤${maxPrice}€` : ''}${over.length ? `, +${over.length} über Budget` : ''} · ${Math.round((Date.now() - now) / 100) / 10}s (rank ${Math.round((T.ranked - T.understood) / 100) / 10}s${T.extra ? `, extra ${Math.round((T.extra - T.ranked) / 100) / 10}s` : ''})`);
  return withPager(out);
}

// ── Demo searches for the search page (computed here, refreshed, free for visitors) ──
// Examples on the search page: varied rooms and kinds of pieces, each with plenty of good finds
const DEMO_QUERIES = ['grünes Sofa unter 700 €', 'Pendelleuchte aus Papier', 'Berber-Teppich', 'Esszimmerstühle aus Cord',
  'Stehlampe aus Messing', 'Couchtisch rund aus Holz', 'Rattan-Sessel', 'Bett mit Polsterkopfteil beige'];
const demos = { list: [], at: 0 };
async function refreshDemos(FEEDS, apiKey) {
  const list = [];
  await Promise.all(DEMO_QUERIES.map(async q => {
    try {
      cache.delete(crypto.createHash('sha1').update(`${seats(q).replace(/\s+/g, ' ').toLowerCase()}||`).digest('hex'));
      const r = await search({ text: q }, FEEDS, apiKey);
      const items = (r.results || []).filter(p => p.score >= 6).slice(0, 8)
        .map(p => ({ shop: p.shop, title: p.title, price: p.price, oldPrice: p.oldPrice, image: p.image, image2: p.image2, link: p.link }));
      if (items.length >= 4) list.push({ q, items });
    } catch (err) { console.error('[search] demo failed:', q, err.message); }
  }));
  list.sort((a, b) => DEMO_QUERIES.indexOf(a.q) - DEMO_QUERIES.indexOf(b.q));
  if (list.length) { demos.list = list; demos.at = Date.now(); }
  console.log(`[search] demos ready: ${list.map(d => `${d.q} (${d.items.length})`).join(', ')}`);
}
function startDemos(FEEDS, apiKey, ready) {
  const run = () => (ready() ? refreshDemos(FEEDS, apiKey) : Promise.resolve()).finally(() => setTimeout(run, demos.list.length ? 6 * 3600_000 : 10_000));
  setTimeout(run, 5_000);
}
function getDemos() { return demos; }

module.exports = { search, startDemos, getDemos };
