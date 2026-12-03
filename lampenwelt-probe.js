// One-off look at the Lampenwelt feed (Awin fid 23157): which category paths
// and columns it has, so the matching rules can be written. Logs only.
const zlib = require('zlib');
const { Readable } = require('stream');
const { parse } = require('csv-parse');

async function probe() {
  const key = (process.env.AWIN_API_KEY || '').trim();
  if (!key) return;
  const cols = ['aw_product_id', 'product_name', 'search_price', 'colour', 'custom_2', 'custom_5', 'merchant_product_category_path', 'merchant_category', 'category_name', 'brand_name', 'in_stock', 'stock_quantity', 'parent_product_id', 'aw_image_url'];
  const url = `https://productdata.awin.com/datafeed/download/apikey/${key}/fid/23157/format/csv/language/de/delimiter/%2C/compression/gzip/columns/${cols.map(encodeURIComponent).join('%2C')}/`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parser = Readable.fromWeb(res.body).pipe(zlib.createGunzip()).pipe(parse({ columns: true, relax_quotes: true, relax_column_count: true, skip_empty_lines: true }));
    const cats = {}, colours = {}, brands = {};
    let n = 0, sample = [];
    for await (const r of parser) {
      n++;
      const p = String(r.merchant_product_category_path || r.merchant_category || r.category_name || '').split(' > ').slice(0, 3).join(' > ');
      cats[p] = (cats[p] || 0) + 1;
      colours[r.colour] = (colours[r.colour] || 0) + 1;
      brands[r.brand_name] = (brands[r.brand_name] || 0) + 1;
      if (n <= 3) sample.push(r);
    }
    const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]);
    console.log(`[lw-probe] rows ${n}`);
    console.log(`[lw-probe] sample ${JSON.stringify(sample).slice(0, 1500)}`);
    top(cats).slice(0, 120).forEach(([k, v]) => console.log(`[lw-probe] cat ${v} | ${k}`));
    console.log(`[lw-probe] colours ${JSON.stringify(top(colours).slice(0, 40))}`);
    console.log(`[lw-probe] brands ${JSON.stringify(top(brands).slice(0, 30))}`);
  } catch (e) { console.log('[lw-probe] failed', e.message); }
}
module.exports = { probe };
