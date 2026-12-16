// MS-PPT 2.1.2: resolve the current edit before reading any slide. A scan
// for text atoms would also include notes, masters and deleted slide content.
const { CFB } = require("xlsx");

const RT = {
  Document: 1000, DocumentAtom: 1001, Slide: 1006, SlidePersist: 1011,
  DrawingGroup: 1035, Drawing: 1036, OutlineRef: 3998, TextHeader: 3999,
  TextChars: 4000, TextStyle: 4001, TextBytes: 4008, Scheme: 2032, SlideList: 4080, UserEdit: 4085,
  CurrentUser: 4086, PersistDirectory: 6002,
};
const ART = {
  DrawingGroup: 0xf000, Pictures: 0xf001, Drawing: 0xf002, Group: 0xf003,
  Shape: 0xf004, PictureEntry: 0xf007, ShapeAtom: 0xf00a, Properties: 0xf00b,
  Textbox: 0xf00d, Anchor: 0xf010,
};
function invalid() { throw new Error("Invalid PowerPoint record"); }
function tooLarge() {
  throw Object.assign(new Error("Presentation exceeds preview limit"), { code: "DOCUMENT_TOO_LARGE" });
}
function record(bytes, offset, end = bytes.length) {
  if (!Number.isInteger(offset) || offset < 0 || offset + 8 > end) invalid();
  const start = offset + 8, next = start + bytes.readUInt32LE(offset + 4);
  if (next > end) invalid();
  return { type: bytes.readUInt16LE(offset + 2), instance: bytes.readUInt16LE(offset) >>> 4,
    data: bytes.subarray(start, next), next };
}
function typed(bytes, offset, type, minSize = 0) {
  const item = record(bytes, offset);
  if (item.type !== type || item.data.length < minSize) invalid();
  return item.data;
}

function currentDocument(bytes, user) {
  const current = typed(user, 0, RT.CurrentUser, 20);
  if (current.readUInt32LE(4) !== 0xe391c05f) invalid();
  let offset = current.readUInt32LE(8), documentId;
  const objects = new Map();
  let edits = 0, entries = 0;
  do {
    if (++edits > 4096) tooLarge();
    const edit = typed(bytes, offset, RT.UserEdit, 28);
    if (edit.length >= 32 && edit.readUInt32LE(28)) invalid();
    documentId ??= edit.readUInt32LE(16);
    const directory = typed(bytes, edit.readUInt32LE(12), RT.PersistDirectory);
    for (let pos = 0; pos < directory.length;) {
      const packed = directory.readUInt32LE(pos);
      const first = packed & 0xfffff, count = packed >>> 20;
      pos += 4;
      if (!count || pos + count * 4 > directory.length) invalid();
      entries += count;
      if (entries > 200000) tooLarge();
      for (let i = 0; i < count; i++, pos += 4) {
        if (!objects.has(first + i)) objects.set(first + i, directory.readUInt32LE(pos));
      }
    }
    const previous = edit.readUInt32LE(8);
    if (previous && previous >= offset) invalid();
    offset = previous;
  } while (offset);
  return { document: typed(bytes, objects.get(documentId), RT.Document), objects };
}

function rgb(value) {
  return "#" + [0, 8, 16].map(shift => ((value >>> shift) & 255).toString(16).padStart(2, "0")).join("");
}

// MS-PPT 2.9.44: paragraph runs precede character runs, and both cover
// the implicit final paragraph break. Never treat arbitrary bytes as styles.
function characterRuns(styles, length, width, palette) {
  let pos = 0, covered = 0, runs = 0;
  const u16 = () => { const n = styles.readUInt16LE(pos); pos += 2; return n; };
  const u32 = () => { const n = styles.readUInt32LE(pos); pos += 4; return n; };
  function runLength() {
    const n = u32();
    if (!n || n > length + 1 - covered || ++runs > 8192) throw new RangeError();
    return n;
  }
  try {
    while (covered <= length) {
      covered += runLength();
      pos += 2; // indent level
      const mask = u32();
      // TextPFException fixed fields through defaultTabSize (2.9.20).
      for (const field of [15, 0x80, 0x10, 0x40, 0x20, 0x800, 0x1000, 0x2000, 0x4000, 0x100, 0x400, 0x8000]) {
        if (mask & field) pos += field === 0x20 ? 4 : 2;
      }
      if (mask & 0x100000) { const stops = u16(); pos += stops * 4; }
      for (const field of [0x10000, 0xe0000, 0x200000]) if (mask & field) pos += 2;
    }
    covered = 0;
    const result = [];
    while (covered <= length && pos < styles.length) {
      const n = runLength(), mask = u32(), css = [];
      if (mask & 0xffff) {
        const flags = u16();
        if (mask & 1) css.push("font-weight:" + (flags & 1 ? "700" : "400"));
        if (mask & 2) css.push("font-style:" + (flags & 2 ? "italic" : "normal"));
        if ((mask & flags) & 4) css.push("text-decoration:underline");
      }
      for (const field of [0x10000, 0x200000, 0x400000, 0x800000]) if (mask & field) pos += 2;
      if (mask & 0x20000) {
        const points = u16();
        if (points > 0 && points <= 4000) css.push(`font-size:${(800 * points / width).toFixed(3)}cqw`);
      }
      if (mask & 0x40000) {
        const value = u32(), index = value >>> 24;
        const color = index === 0xfe ? rgb(value) : palette[index];
        if (color) css.push("color:" + color);
      }
      if (mask & 0x80000) pos += 2;
      if (pos > styles.length) return [];
      result.push({ start: covered, end: covered + n, style: css.join(";") });
      covered += n;
    }
    return covered >= length ? result : [];
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return []; // The text remains readable if the optional style data is incomplete.
  }
}

function parsePpt(bytes, { firstOnly, slideLabel, htmlLimit, escapeHtml }) {
  const file = CFB.read(bytes, { type: "buffer" });
  const stream = name => CFB.find(file, "/" + name)?.content;
  const data = stream("PowerPoint Document"), user = stream("Current User");
  if (!data || !user) invalid();
  const { document, objects } = currentDocument(data, user);
  let count = 0, truncated = false;
  function* children(parent) {
    for (let pos = 0; pos < parent.length;) {
      if (++count > 200000) tooLarge();
      const child = record(parent, pos);
      yield child;
      pos = child.next;
    }
  }
  // Only descend into known drawing containers. Embedded documents, client
  // data and master objects do not belong on the slide.
  function* drawingRecords(parent, containers, wanted, depth = 0) {
    if (depth > 32) tooLarge();
    for (const child of children(parent)) {
      if (child.type === wanted) yield child;
      else if (containers.includes(child.type)) yield* drawingRecords(child.data, containers, wanted, depth + 1);
    }
  }

  const pictures = [];
  let slideList, width = 5760, height = 4320;
  for (const item of children(document)) {
    if (item.type === RT.SlideList && item.instance === 0) slideList = item.data;
    if (item.type === RT.DocumentAtom) {
      width = item.data.readInt32LE(0); height = item.data.readInt32LE(4);
      if (width <= 0 || height <= 0) invalid();
    }
    if (item.type === RT.DrawingGroup) {
      for (const entry of drawingRecords(item.data, [ART.DrawingGroup, ART.Pictures], ART.PictureEntry)) {
        pictures.push(entry.data.readUInt32LE(28));
      }
    }
  }
  if (!slideList) invalid();
  const slides = [];
  let slide;
  for (const item of children(slideList)) {
    if (item.type === RT.SlidePersist) {
      if (slides.length === (firstOnly ? 1 : 200)) { truncated = !firstOnly; break; }
      slide = { id: item.data.readUInt32LE(0), outline: [] };
      slides.push(slide);
    } else if (slide && item.type === RT.TextHeader) {
      slide.outline.push(null);
    } else if (slide?.outline.length && [RT.TextChars, RT.TextBytes].includes(item.type)) {
      slide.outline[slide.outline.length - 1] = item;
    } else if (item.type === RT.TextStyle && slide?.outline.at(-1)) {
      slide.outline.at(-1).style = item.data;
    }
  }
  if (!slides.length) invalid();
  const pictureStream = stream("Pictures");
  let remaining = htmlLimit - 512;
  function textBody(item, palette) {
    if (!item || !item.data.length) return "";
    if (remaining < 16) { truncated = true; return ""; }
    const unicode = item.type === RT.TextChars;
    if (unicode && item.data.length % 2) invalid();
    const size = Math.min(item.data.length, (remaining - 8) * (unicode ? 2 : 1));
    if (size < item.data.length) truncated = true;
    const text = item.data.toString(unicode ? "utf16le" : "latin1", 0, size);
    const plain = s => escapeHtml(s.replace(/[\r\v]/g, "\n").replace(/[\x00-\x08\x0c\x0e-\x1f]/g, ""));
    const length = item.data.length / (unicode ? 2 : 1);
    const runs = item.style ? characterRuns(item.style, length, width, palette) : [];
    let escaped = runs.length ? runs.filter(run => run.start < text.length).map(run => {
      const value = plain(text.slice(run.start, run.end));
      return run.style ? `<span style="${run.style}">${value}</span>` : value;
    }).join("") : plain(text);
    if (escaped.length > remaining - 8) {
      escaped = plain(text).slice(0, remaining - 8).replace(/&[^;]*$/, "");
      truncated = true;
    }
    if (!escaped) return "";
    remaining -= escaped.length + 7;
    return "<p>" + escaped + "</p>";
  }
  function imageBody(index) {
    const offset = pictures[index - 1];
    if (!pictureStream || !Number.isInteger(offset) || offset + 8 > pictureStream.length) {
      truncated = true;
      return "";
    }
    const image = record(pictureStream, offset);
    const payload = image.data.subarray(image.instance & 1 ? 33 : 17);
    const png = image.type === 0xf01e && payload.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
    const jpeg = [0xf01d, 0xf02a].includes(image.type) && payload.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
    if ((!png && !jpeg) || 4 * Math.ceil(payload.length / 3) + 128 > remaining) { truncated = true; return ""; }
    const html = '<img style="width:100%;height:100%" alt="" src="data:image/' + (png ? "png" : "jpeg") + ';base64,' + payload.toString("base64") + '">';
    remaining -= html.length;
    return html;
  }
  const output = [];
  const percent = (n, extent) => (100 * n / extent).toFixed(3) + "%";
  for (const [index, { id, outline }] of slides.entries()) {
    const contents = typed(data, objects.get(id), RT.Slide);
    const blocks = [], used = new Set();
    const palette = [];
    for (const item of children(contents)) {
      if (item.type === RT.Scheme && item.instance === 1 && item.data.length === 32) {
        for (let i = 0; i < 32; i += 4) palette.push(rgb(item.data.readUInt32LE(i)));
        break;
      }
    }
    let background = palette[0] || "#ffffff";
    const label = escapeHtml(slideLabel.replace("{number}", String(index + 1)));
    if (remaining < label.length + 256) { truncated = true; break; }
    remaining -= label.length + 256;
    for (const shape of drawingRecords(contents, [RT.Drawing, ART.Drawing, ART.Group], ART.Shape)) {
      let box = "", picture = 0, textbox, shapeType, backgroundShape = false;
      let fill = "", fillFlags = 0, fillType = 0;
      for (const item of children(shape.data)) {
        if (item.type === ART.ShapeAtom) {
          shapeType = item.instance;
          backgroundShape = Boolean(item.data.readUInt32LE(4) & 0x400);
        }
        if (item.type === ART.Textbox) textbox = item.data;
        if (item.type === ART.Properties) {
          for (let i = 0; i < item.instance; i++) {
            const property = item.data.readUInt16LE(i * 6) & 0xbfff;
            const value = item.data.readUInt32LE(i * 6 + 2);
            if (property === 260) picture = value;
            if (property === 0x180) fillType = value;
            if (property === 0x181) fill = value >>> 24 === 8 ? palette[value & 255] : value >>> 24 === 0 ? rgb(value) : "";
            if (property === 0x1bf) fillFlags = value;
          }
        }
        if (item.type === ART.Anchor && [8, 16].includes(item.data.length)) {
          const size = item.data.length / 4;
          const [top, left, right, bottom] = [0, 1, 2, 3].map(n => item.data.readIntLE(n * size, size));
          if (left < right && top < bottom) {
            box = `left:${percent(left, width)};top:${percent(top, height)};width:${percent(right-left, width)};height:${percent(bottom-top, height)}`;
          }
        }
      }
      if (fillType || ((fillFlags & 0x100000) && !(fillFlags & 0x10))) fill = "";
      if (backgroundShape) {
        if (fill) background = fill;
        continue;
      }
      if (remaining < 256) { truncated = true; break; }
      const body = [];
      if (picture) body.push(imageBody(picture));
      const texts = [];
      if (textbox) for (const atom of children(textbox)) {
        if (atom.type === RT.OutlineRef) {
          const ref = atom.data.readUInt32LE(0);
          used.add(ref);
          texts.push(outline[ref]);
        } else if ([RT.TextChars, RT.TextBytes].includes(atom.type)) texts.push(atom);
        else if (atom.type === RT.TextStyle && texts.at(-1)) texts[texts.length - 1] = { ...texts.at(-1), style: atom.data };
      }
      for (const atom of texts) body.push(textBody(atom, palette));
      if (body.some(Boolean) || (box && fill)) {
        const css = [box || "position:relative", fill && "background-color:" + fill,
          shapeType === 3 && "border-radius:50%", shapeType === 2 && "border-radius:8%"].filter(Boolean).join(";");
        remaining -= css.length + 32;
        blocks.push(`<div style="${css}">${body.join("")}</div>`);
      }
    }
    for (const [n, atom] of outline.entries()) if (!used.has(n)) blocks.push(textBody(atom, palette));
    output.push(`<section class="YAAM-slide" title="${label}" style="background-color:${background};color:${palette[1] || "#000000"};aspect-ratio:${width}/${height}">${blocks.join("")}</section>`);
  }
  return { kind: "html", html: `<article data-pptx-slides style="--pptx-ratio:${width / height}">${output.join("")}</article>`, truncated,
    noticeKey: "This preview may differ from the original document layout." };
}
module.exports = { parsePpt };
