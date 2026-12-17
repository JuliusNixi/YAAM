// Deterministic vector pages, with real xref offsets and no Python dependency.
function makePdf({texts = ['Prima pagina', 'Seconda pagina'], width = 420, height = 595} = {}) {
  const font = 3 + texts.length;
  const contents = font + 1;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${texts.map((_, i) => `${i + 3} 0 R`).join(' ')}] /Count ${texts.length} >>`,
    ...texts.map((_, i) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${contents + i} 0 R >>`),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const [i, text] of texts.entries()) {
    const escaped = text.replace(/[\\()]/g, '\\$&');
    const stream = `${i % 2 ? '0.7 0.3 0.15' : '0.15 0.35 0.7'} rg 32 100 150 80 re f\nBT /F1 17 Tf 32 250 Td (${escaped}) Tj ET\n`;
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  }
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
module.exports = {makePdf};
