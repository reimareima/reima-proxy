// Some feed rows carry UTF-8 text that was read as Latin-1 somewhere upstream,
// e.g. "AlmerÃ­a" instead of "Almería". Undo that, but only where the result is
// clean UTF-8, so correct text is never touched.
const BROKEN = /[\u00C2-\u00C3][\u0080-\u00BF]/;

function fixText(s) {
  if (typeof s !== 'string' || !BROKEN.test(s) || /[^\u0000-\u00FF]/.test(s)) return s;
  const t = Buffer.from(s, 'latin1').toString('utf8');
  return t.includes('\uFFFD') ? s : t;
}

function fixRow(r) {
  for (const k in r) if (typeof r[k] === 'string') r[k] = fixText(r[k]);
  return r;
}

module.exports = { fixText, fixRow };
