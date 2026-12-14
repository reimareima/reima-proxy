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

const S = 'Sofas & Sessel > ';
const T = 'Tische & Stühle > ';
const B = 'Betten & Matratzen > ';
const A = 'Aufbewahrung & Schränke > ';
const BE = A + 'Schrank- & Regalsysteme > BESTÅ Schranksystem > ';
const LL = 'Beleuchtung > Lampen & Leuchten > ';
const DL = 'Beleuchtung > Dekoleuchten > ';
const D = 'Dekoration > ';
const X = 'Textilien & Teppiche > ';
const RUG = X + 'Teppiche > ';
const V = 'Vorhänge & Rollos > ';
const P = 'Pflanzen & Pflanzentöpfe > ';
const BM = 'Büromöbel & Gamingmöbel > ';
const O = 'Organizer & Ordnungshelfer > ';
const all = (base, names) => names.map(n => base + n);

const IKEA_RULES = [
  // ── Specific first
  [/lichterkette/,                                  [DL + 'LED-Lichterketten']],
  [/led.?kerze|flammenlose/,                        [D + 'Kerzen & Kerzenhalter > LED-Kerzen']],
  [/kunst(pflanze|baum|blume)|künstliche?r?s? |pflanze|zimmerpflanze|olivenbaum|monstera|ficus|palme/, [P + 'Pflanzen & Blumen > Kunstpflanzen & -blumen']],
  [/übertopf|blumentopf|pflanztopf|pflanzkübel/,    [P + 'Blumentöpfe & Übertöpfe > Blumentöpfe für drinnen']],
  [/blumenständer|pflanzenständer/,                 [P + 'Blumentöpfe & Übertöpfe > Pflanzenrollwagen & Blumenständer']],
  [/standspiegel|ganzkörperspiegel|bodenspiegel/,   [D + 'Spiegel > Standspiegel', D + 'Spiegel > Große Spiegel']],

  // ── Lighting
  [/schreibtischlampe|schreibtischleuchte|arbeitsleuchte|klemmleuchte/, [LL + 'Arbeitsleuchten']],
  [/nachttischlampe|tischlampe|tischleuchte|leselampe/, [LL + 'Tischleuchten', DL + 'Tischleuchten & Dekolichter@0.6']],
  [/stehlampe|stehleuchte|bogenlampe|deckenfluter|standleuchte/, [LL + 'Standleuchten']],
  [/pendel|hängelampe|hängeleuchte|esstischlampe|kronleuchter/, [LL + 'Deckenbeleuchtung > Hängeleuchten & Hängelampen', LL + 'Deckenbeleuchtung@0.7']],
  [/deckenstrahler|strahler|spots?\b/,              [LL + 'Spots']],
  [/deckenlampe|deckenleuchte/,                     [LL + 'Deckenbeleuchtung']],
  [/wandlampe|wandleuchte/,                         [LL + 'Wandleuchten']],
  [/lampenschirm/,                                  [LL + 'Schirme & Leuchtenfüße']],
  [/lampe|leuchte|\blicht\b/,                      [LL + 'Tischleuchten', LL + 'Standleuchten', LL + 'Deckenbeleuchtung > Hängeleuchten & Hängelampen', LL + 'Wandleuchten@0.6'], /^(?!.*(nachtlicht|sensor|batterie)).*/],
  [/laterne|windlicht/,                             [D + 'Kerzen & Kerzenhalter > Laternen & Windlichter']],

  // ── Rugs
  [/fußmatte|türmatte|fussmatte/,                   [RUG + 'Fußmatten']],
  [/läufer/,                                        [RUG + 'Läufer und Kleine Teppiche']],
  [/fell/,                                          [RUG + 'Schaffelle, Kuhfelle & Kunstfelle']],
  [/runder teppich|teppich rund/,                   [RUG + 'Runde Teppiche', RUG + 'Mittelgroße & große Teppiche@0.6']],
  [/teppich/,                                       [RUG + 'Mittelgroße & große Teppiche', RUG + 'Handgearbeitete Teppiche', RUG + 'Runde Teppiche@0.6', RUG + 'Läufer und Kleine Teppiche@0.5']],

  // ── Textiles
  [/tagesdecke|bettüberwurf/,                       [X + 'Schlafzimmertextilien > Tagesdecken & Bettüberwürfe']],
  [/bettwäsche|bettbezug/,                          [X + 'Schlafzimmertextilien > Bettwäsche & Bettbezüge']],
  [/stuhlkissen|sitzkissen|sitzauflage/,            [X + 'Sitzkissen & Stuhlkissen']],
  [/kissen/,                                        [X + 'Kissen & Kissenbezüge > Dekokissen & Sofakissen', X + 'Kissen & Kissenbezüge > Kissenhüllen@0.8']],
  [/decke|plaid|überwurf/,                          [X + 'Kuscheldecken & Plaids']],
  [/plissee|rollo|jalousie/,                        [V + 'Rollos & Plissees']],
  [/vorhang|vorhänge|gardine|ösenschal|schlaufenschal/, all(V + 'Gardinen & Gardinenschals > ', ['Blickdichte Vorhänge', 'Transparente Gardinen', 'Abdunkelnde Vorhänge', 'Verdunkelungsvorhänge@0.7'])],

  // ── Seating
  [/pouf|sitzpouf|sitzwürfel/,                      [S + 'Hocker & Fußhocker > Poufs & Stoffhocker', S + 'Hocker & Fußhocker > Hocker & Fußhocker, Leder- & Kunstleder@0.7']],
  [/fußhocker|polsterhocker/,                       all(S + 'Hocker & Fußhocker > ', ['Poufs & Stoffhocker', 'Hocker & Fußhocker, Leder- & Kunstleder', 'Hocker, Rattan@0.7'])],
  [/barhocker|tresenhocker/,                        [T + 'Bartische & -stühle > Barhocker & Barstuhl']],
  [/hocker/,                                        [T + 'Hocker', S + 'Hocker & Fußhocker@0.7']],
  [/schaukelstuhl|schaukelsessel/,                  [S + 'Sessel > Sessel, Textil', S + 'Sessel > Loungesessel@0.8']],
  [/bürostuhl|schreibtischstuhl|drehstuhl|gamingstuhl|gaming-stuhl|chefsessel/, [BM + 'Schreibtischstühle & Bürostühle', BM + 'Gamingmöbel > Gaming-Stühle@0.6', BM + 'Konferenzstühle@0.5']],
  [/relaxsessel|fernsehsessel|tv-sessel/,           [S + 'Sessel > Relaxsessel & Fernsehsessel']],
  [/rattansessel|korbsessel/,                       [S + 'Sessel > Korb- & Rattansessel']],
  [/ledersessel/,                                   [S + 'Sessel > Leder- & Kunstledersessel']],
  [/sessel/,                                        all(S + 'Sessel > ', ['Sessel, Textil', 'Loungesessel', 'Leder- & Kunstledersessel@0.8', 'Korb- & Rattansessel@0.7'])],
  [/recamiere|récamière|ottomane|chaiselongue/,     [S + 'Récamieren', S + 'Sofas > Sofas mit Récamieren@0.8']],
  [/schlafsofa|schlafcouch|bettsofa/,               [S + 'Schlafsofas']],
  [/ecksofa|eckcouch|l-sofa|l-form|wohnlandschaft|u-sofa/, [S + 'Sofas > Ecksofas', S + 'Sofas > Sofas mit Récamieren@0.7']],
  [/(?<!\d\s?-\s?)2[\s-]?sitzer(?!\s?-\s?\d)|zweisitzer/, [S + 'Sofas > 2er-Sofas', S + 'Sofas > 3er-Sofas@0.6']],
  [/(?<!\d\s?-\s?)3[\s-]?sitzer|dreisitzer/,        [S + 'Sofas > 3er-Sofas', S + 'Sofas > 2er-Sofas@0.6']],
  [/big.?sofa|4[\s-]?sitzer/,                        [S + 'Sofas > 3er-Sofas', S + 'Sofas > Sofas mit Récamieren@0.8', S + 'Sofas > Ecksofas@0.7']],
  [/sofa|couch(?!tisch)/,                           [S + 'Sofas > 3er-Sofas', S + 'Sofas > 2er-Sofas', S + 'Sofas > Sofas mit Récamieren@0.7', S + 'Sofas > Ecksofas@0.5']],
  [/sitzbank|bank\b|bänke/,                         all(T + 'Sitzbänke > ', ['Esszimmerbänke', 'Flurbänke', 'Sitzbänke mit Stauraum', 'Bettbänke@0.7'])],
  [/esszimmerstuhl|polsterstuhl|armlehnstuhl|holzstuhl|freischwinger|stuhl|stühle/, [T + 'Esszimmermöbel > Esszimmerstühle']],

  // ── Beds
  [/boxspring/,                                     [B + 'Betten > Boxspringbetten']],
  [/polsterbett/,                                   [B + 'Betten > Polsterbetten']],
  [/tagesbett|daybett|gästebett/,                   [B + 'Betten > Gäste- & Tagesbetten']],
  [/kopfteil/,                                      [B + 'Bett-Kopfteile']],
  [/bettgestell|bettrahmen|bett\b|doppelbett|holzbett|metallbett/, all(B + 'Betten > ', ['Doppelbetten', 'Betten mit Stauraum', 'Polsterbetten@0.8', 'Einzelbetten@0.6'])],

  // ── Tables
  [/essgruppe|tischgruppe|sitzgruppe/,              [T + 'Esszimmermöbel > Essgruppen']],
  [/schreibtisch|arbeitstisch|computertisch|pc-tisch|gamingtisch|gaming-tisch/, all(BM + 'Schreibtische & Arbeitsplätze > ', ['PC-Tische & PC-Schreibtische', 'Höhenverstellbare Schreibtische', 'Schreibtische fürs Büro', 'Schreibtischsysteme > Bürotische & Büroschreibtische > Schreibtischkombinationen', 'Schreibtischsysteme > IDÅSEN System > IDÅSEN Büroschreibtische@0.7', 'Schreibtischsysteme > TROTTEN System > TROTTEN Büroschreibtische@0.7', 'Schreibtischsysteme > MITTZON System > MITTZON Schreibtische@0.6', 'Gaming-Tische@0.6'])],
  [/nachttisch|nachtschrank|nachtkonsole/,          [A + 'Kommoden & Schubladenschränke > Nachttische & Beistelltische']],
  [/schminktisch|frisiertisch/,                     [A + 'Kommoden & Schubladenschränke > Schminktische']],
  [/couchtisch|sofatisch|wohnzimmertisch/,          [T + 'Wohnzimmertische > Couchtische']],
  [/beistelltisch|satztisch/,                       [T + 'Wohnzimmertische > Beistelltische', T + 'Wohnzimmertische > Satztische', A + 'Kommoden & Schubladenschränke > Nachttische & Beistelltische@0.6']],
  [/bartisch|stehtisch|theke|tresen/,               [T + 'Bartische & -stühle > Theken', T + 'Bartische & -stühle > Bartische mit Hocker@0.7']],
  [/ausziehtisch|klapptisch|esstisch ausziehbar/,   [T + 'Tische > Klapp- & Ausziehtische', T + 'Esszimmermöbel > Esstische@0.6']],
  [/esstisch|küchentisch|esszimmertisch/,           [T + 'Esszimmermöbel > Esstische', T + 'Tische > Runde Esstische', T + 'Tische > Klapp- & Ausziehtische@0.5'], /^(?!.*(klapptisch|klappbar)).*/],
  [/\btische?\b|(holz|glas|marmor|runder?|ovaler?)tisch/, [T + 'Esszimmermöbel > Esstische', T + 'Wohnzimmertische > Couchtische@0.7', T + 'Wohnzimmertische > Beistelltische@0.7']],

  // ── Storage
  [/vitrine/,                                       [BE + 'BESTÅ Vitrinen']],
  [/lowboard|tv-board|tv-bank|tv-schrank|fernsehschrank|tv-möbel/, [BE + 'BESTÅ TV-Bänke']],
  [/highboard/,                                     [BE + 'BESTÅ Schränke', A + 'Sideboards & Beistelltische > Sideboards, Büfetts & Anrichten@0.8', BE + 'BESTÅ Vitrinen@0.6']],
  [/sideboard|anrichte/,                  [A + 'Sideboards & Beistelltische > Sideboards, Büfetts & Anrichten', BE + 'BESTÅ Sideboards & Kommoden']],
  [/wohnwand|schrankwand/,                          [BE + 'BESTÅ Wohn- & Regalwände']],
  [/kommode/,                                       [A + 'Kommoden & Schubladenschränke > Kommoden', BE + 'BESTÅ Sideboards & Kommoden@0.7']],
  [/eckkleiderschrank|eckschrank/,                  [A + 'Kleiderschränke > Eckkleiderschränke']],
  [/kleiderschrank|garderobenschrank|schwebetür|schiebetür/, all(A + 'Kleiderschränke > ', ['Einzelschränke', 'Drehtürenschränke', 'Kleiderschränke mit Schiebetüren', 'Einbaukleiderschränke@0.8', 'Flur- & Garderobenschränke@0.7', 'Eckkleiderschränke@0.6', 'Offene Kleiderschranklösungen@0.5'])],
  [/wandregal|hängeregal|wandboard/,                [A + 'Regale & Allzweckregale > Wandregale']],
  [/raumteiler/,                                    [A + 'Raumteiler', A + 'Regale & Allzweckregale > Würfelregale@0.7']],
  [/bücherregal|standregal|(?<!schuh)regal/,                  all(A + 'Regale & Allzweckregale > ', ['Bücherregale', 'Standregale', 'Würfelregale@0.7', 'Wandregale@0.6'])],
  [/garderobenständer|kleiderständer/,              ['Organizer & Ordnungshelfer > Kleiderschrank Organizer & Ordnungssysteme > Kleiderständer & Garderobenständer']],
  [/schuhschrank|schuhregal|schuhbank|schuhkipper/,                                  ['Organizer & Ordnungshelfer > Kleiderschrank Organizer & Ordnungssysteme > Schuhschränke']],
  // "Schrank" on its own: wardrobes and the living-room cabinets
  [/\bschrank\b|\bschränke\b|hochschrank|mehrzweckschrank|wohnzimmerschrank/, [A + 'Kleiderschränke > Einzelschränke', A + 'Kleiderschränke > Drehtürenschränke', BE + 'BESTÅ Schränke', BE + 'BESTÅ Grundelemente mit Türen > BESTÅ Standschränke', BE + 'BESTÅ Vitrinen@0.8', A + 'Kleiderschränke > Einbaukleiderschränke@0.7', A + 'Kleiderschränke > Flur- & Garderobenschränke@0.7']],
  [/garderobe(?!nschrank|nständer)|hakenleiste|wandhaken|kleiderhaken/, [O + 'Kleiderschrank Organizer & Ordnungssysteme > Kleiderständer & Garderobenständer', A + 'Kleiderschränke > Flur- & Garderobenschränke', O + 'Wandorganizer > Kleiderbügel & Haken > Garderobenhaken, Wandhaken & Hakenleisten@0.5', T + 'Sitzbänke > Flurbänke@0.5']],
  [/korb|körbe/,                                    ['Organizer & Ordnungshelfer > Boxen & Körbe > Körbe']],

  // ── Decor
  [/spiegel/,                                       all(D + 'Spiegel > ', ['Wandspiegel', 'Große Spiegel', 'Runde Spiegel', 'Standspiegel@0.6'])],
  [/wanduhr|\buhr\b/,                               [D + 'Uhren > Wand- & Tischuhren']],
  [/bilderrahmen/,                                  [D + 'Rahmen, Bilder & Gemälde > Bilder- & Fotorahmen']],
  [/poster|kunstdruck|wandbild|\bbild\b|bilder\b|gemälde|leinwand/, [D + 'Rahmen, Bilder & Gemälde > Bilder mit Rahmen & Bilder-Sets', D + 'Rahmen, Bilder & Gemälde > Poster & Plakate']],
  [/tablett|etagere/,                               ['Geschirr & Küchenaccessoires > Servierschüsseln, -platten & Tabletts > Tabletts', 'Geschirr & Küchenaccessoires > Servierschüsseln, -platten & Tabletts > Etageren & Tortenständer@0.6']],
  [/vase/,                                          [D + 'Vasen & Schalen > Vasen']],
  [/schale|schüssel/,                               [D + 'Vasen & Schalen > Schüsseln & Schalen']],
  [/kerzenständer|kerzenhalter|kerzenleuchter|teelicht/, [D + 'Kerzen & Kerzenhalter > Kerzenständer']],
  [/duftkerze/,                                     [D + 'Kerzen & Kerzenhalter > Duftkerzen']],
  [/kerze/,                                         [D + 'Kerzen & Kerzenhalter > Kerzen, unparfümiert', D + 'Kerzen & Kerzenhalter > Duftkerzen@0.7']],
  [/skulptur|figur|deko/,                           [D + 'Deko-Accessoires']],
];
const IKEA_EXCLUDE = /^(?!.*(kunst|künstlich)).*(\bkamin|vinyl|laminat|parkett|fliese|tapete|wandfarbe|teppichboden|glühbirne|leuchtmittel|kabel|außen|aussen|garten|outdoor|solar)/;
// Every category a rule can return; rows outside them aren't kept
const KEEP = IKEA_RULES.flatMap(r => r[1].map(p => p.split('@')[0]));
const keep = path => KEEP.some(k => path === k || path.startsWith(k + ' > '));

// IKEA sells many parts in the same categories (a BILLY shelf board, a
// sofa corner element, a table top). The product type is the first word
// after the name in capitals ("LÅDMAKARE Boden ..."): parts are skipped.
const PART = /^(böden|boden|einlegeb\w*|zwischenb\w*|deckplatte\w*|sockel\w*|ansatz\w*|sitzschale\w*|tischplatte\w*|platte\w*|gestell\w*|untergestell\w*|beine?|bein\w*|fuß|füße|\w*element\w*|bezug\w*|\w*bezüge|\w*bezug|griff\w*|knopf\w*|knöpfe|scharnier\w*|schublade\w*|korpus\w*|front\w*|tür|türen|glastür\w*|zubehör|halterung\w*|kabel\w*|glühbirne\w*|leuchtmittel|rückwand\w*|kopfstütze\w*|armlehne\w*|rückenkissen|lattenrost\w*|\w*matratze\w*|\w*platte\w*|tischbein\w*|deckel\w*|\w*tasche\w*|schuhlöffel|paneel\w*|mittleres|seitenteil\w*|\w*türe?n?|sitzunterlage\w*|[\wäöüß]*schutz|fußbodenschutz|aufsatz\w*|konsole\w*|drahtkorb\w*|\w*boden|\w*böden|regalboden\w*|kleiderstange\w*|aufhängung\w*|schiene\w*|wandschiene\w*|innenkissen|einsatz\w*|einsätze|füllung\w*|ersatz\w*|verbindungs\w*|abdeckung\w*|schutzbezug\w*|schonbezug\w*|polster\w*)$/i;
const KEEP_TYPE = /^(kissenbezug|kissenbezüge|bettwäsche\w*)$/i;
function typeWord(title) {
  const w = String(title).split(/\s+/).find(x => /[a-zäöüß]/.test(x) && !/^\d/.test(x));
  const ws = String(title).split(/\s+/).filter(x => /[a-zäöüß]/.test(x) && !/^\d/.test(x) && !/^(extra|neu|new)$/i.test(x));
  const w2 = ws[0];
  if (w2 !== w) return w2 ? w2.replace(/[^A-Za-zÄÖÜäöüß-]/g, '') : '';
  return w ? w.replace(/[^A-Za-zÄÖÜäöüß-]/g, '') : '';
}
// "SÖDERHAMN 3er-Sofa Gunnared beige Gunnared beige": the colour comes twice
function tidy(t) {
  t = String(t).replace(/\s+/g, ' ').trim();
  for (let n = 4; n >= 1; n--) {
    const w = t.split(' ');
    if (w.length >= 2 * n && w.slice(-n).join(' ') === w.slice(-2 * n, -n).join(' ')) return w.slice(0, -n).join(' ');
  }
  return t;
}

const fieldsOf = p => { const f = {}; for (const x of p.fields || []) f[x.name] = x.value; return f; };

function shapeRow(p, seen, cats) {
  const f = fieldsOf(p);
  const path = String(f.category_type || (p.categories || []).map(c => c.name).join(' > ')).replace(/\s+/g, ' ').trim();
  if (cats) cats.set(path, (cats.get(path) || 0) + 1);
  if (!keep(path)) return null;
  const o = (p.offers || [])[0];
  if (!o || (o.availability && !/in stock/i.test(o.availability))) return null;
  const price = parseFloat(((o.priceHistory || [])[0] || {}).price?.value) || 0;
  if (!price) return null;
  const title = tidy(String(p.shortDescription || p.name || '').replace(/^IKEA\s+(?!PS\b)/i, ''));
  const type = typeWord(title);
  if (PART.test(type) && !KEEP_TYPE.test(type)) return null;
  if (/für draußen|outdoor|garten|weihnacht|schneemann|advent|nikolaus|halloween|spinne|fledermaus|hängedekoration/i.test(title)) return null;
  // Cushions, boxes and baskets only count where IKEA files them as such
  if (/^(\w*kissen|\w*polster|box\w*|kasten|körbe|korb|einsatz\w*)$/i.test(type) && !/^(Textilien|Organizer|Dekoration|Sofas & Sessel > Hocker)/.test(path)) return null;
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
    aw_image_url: String((p.productImage || {}).url || f.image_link_thumb || '').replace(/\?.*$/, '') + '?f=s',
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
