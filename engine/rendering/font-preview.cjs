const {createCanvas, GlobalFonts} = require('@napi-rs/canvas');
const fontkit = require('fontkit');

// This codec runs once per request in the bounded document-adapter process.
// The alias is private to that process and never installs a system font.
function fontPreview(bytes, thumbnail) {
  const font = fontkit.create(bytes);
  if (!font.hasGlyphForCodePoint || !GlobalFonts.register(bytes, 'YAAMSpecimen')) {
    throw new Error('Invalid font');
  }
  const supported = value => Array.from(value).filter(c => font.hasGlyphForCodePoint(c.codePointAt(0))).join('');
  const alphabet = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz', '0123456789 àèéìòù!?']
    .map(supported).map(row => row.trim()).filter(Boolean);
  let headline = supported('Aa');
  let rows = alphabet;
  if (headline.length < 2) {
    // A symbol font or another writing system may have no Latin letters.
    const characters = [];
    for (const point of font.characterSet) {
      if (point < 0x21 || point > 0x10ffff || !font.hasGlyphForCodePoint(point)) continue;
      const character = String.fromCodePoint(point);
      if (/[\p{Z}\p{Cc}\p{Cf}\p{Cs}\p{Cn}]/u.test(character)) continue;
      characters.push(character);
      if (characters.length === 48) break;
    }
    if (!characters.length) throw new Error('Font has no visible characters');
    headline = characters.slice(0, 2).join('');
    rows = Array.from({length:Math.ceil(characters.length / 16)}, (_, i) => characters.slice(i * 16, (i + 1) * 16).join(''));
  }

  const canvas = createCanvas(thumbnail ? 144 : 960, thumbnail ? 96 : 170 + rows.length * 64);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#202124';
  function draw(value, size, left, top, width, height, center = false) {
    ctx.font = size + 'px YAAMSpecimen';
    const metrics = ctx.measureText(value);
    const inkWidth = metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight;
    const inkHeight = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
    const scale = Math.min(1, width / Math.max(1, inkWidth), height / Math.max(1, inkHeight));
    ctx.save();
    ctx.translate(left + (center ? (width - inkWidth * scale) / 2 : 0), top + (height - inkHeight * scale) / 2);
    ctx.scale(scale, scale);
    ctx.fillText(value, metrics.actualBoundingBoxLeft, metrics.actualBoundingBoxAscent);
    ctx.restore();
  }
  if (thumbnail) draw(headline, 80, 8, 8, 128, 80, true);
  else {
    draw(headline, 124, 32, 20, 896, 128);
    rows.forEach((value, i) => draw(value, 46, 32, 158 + 64 * i, 896, 54));
  }
  const alt = [font.fullName || font.familyName, headline, ...(thumbnail ? [] : rows)].filter(Boolean).join(' · ');
  return {kind:'image', src:canvas.toDataURL('image/png'), alt};
}

module.exports = {fontPreview};
