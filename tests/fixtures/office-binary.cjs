const XLSX = require("xlsx");

// Synthetic legacy Word fixture: one Unicode text piece in a CFB container.
// No source documents, system applications or external fixture downloads.
function makeDoc(text) {
  const word = Buffer.alloc(1024 + text.length * 2);
  word.writeUInt16LE(0xa5ec, 0);
  word.writeUInt16LE(0x00c1, 2);
  word.writeUInt32LE(1024, 0x18);
  word.writeUInt32LE(word.length, 0x1c);
  word.writeUInt32LE(text.length, 0x4c);
  word.write(text, 1024, "utf16le");
  const table = Buffer.alloc(21);
  table[0] = 2;
  table.writeUInt32LE(16, 1);
  table.writeUInt32LE(text.length, 9);
  table.writeUInt32LE(1024, 15);
  const cfb = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(cfb, "WordDocument", word);
  XLSX.CFB.utils.cfb_add(cfb, "0Table", table);
  return XLSX.CFB.write(cfb, { type: "buffer" });
}

function makePpt({ encrypted = false, missingSlide = false } = {}) {
  function record(type, data, options = 0) {
    const header = Buffer.alloc(8);
    header.writeUInt16LE(options);
    header.writeUInt16LE(type, 2);
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data]);
  }
  const container = (type, ...children) => record(type, Buffer.concat(children), 15);
  const words = (...values) => {
    const bytes = Buffer.alloc(4 * values.length);
    values.forEach((value, i) => bytes.writeUInt32LE(value, i * 4));
    return bytes;
  };
  const outlineTitle = record(4008, Buffer.from("Prima diapositiva: caffè", "latin1"));
  const textBox = atom => container(0xf004,
    record(0xf010, words(540, 1440, 4320, 1620)), record(0xf00d, atom));
  const slide = shape => container(1006, container(1036, container(0xf002, container(0xf003, shape))));
  const pictureProperty = Buffer.alloc(6);
  pictureProperty.writeUInt16LE(0x4104); // pib: 1-based BLIP reference
  pictureProperty.writeUInt32LE(1, 2);
  const picture = container(0xf004, record(0xf010, words(1800, 1440, 4320, 3000)),
    record(0xf00b, pictureProperty, 0x13));
  function solidShape(id, flags, color, anchor) {
    const fill = Buffer.alloc(6);
    fill.writeUInt16LE(0x181);
    fill.writeUInt32LE(color, 2);
    return container(0xf004, record(0xf00a, words(id, flags), 0x12),
      record(0xf00b, fill, 0x13), record(0xf010, anchor));
  }
  const background = solidShape(10, 0x400, 0xdcf0fa, words(0, 0, 5760, 4320));
  const rectangle = solidShape(11, 0x200, 0x4060c0, words(1500, 300, 1200, 2400));
  const first = slide(Buffer.concat([background, rectangle, textBox(record(3998, words(0))), picture]));
  const caption = "Seconda diapositiva 東京 <b>testo</b>";
  const end = caption.length + 1;
  const pf = Buffer.alloc(10);
  pf.writeUInt32LE(end); // one paragraph, no paragraph overrides
  const cf = Buffer.alloc(16);
  cf.writeUInt32LE(7); // "Seconda" only
  cf.writeUInt32LE(0x60003, 4); // explicit bold, italic, point size and RGB
  cf.writeUInt16LE(3, 8);
  cf.writeUInt16LE(18, 10);
  cf.writeUInt32LE(0xfe663399, 12);
  const second = slide(textBox(Buffer.concat([record(4000, Buffer.from(caption, "utf16le")),
    record(4001, Buffer.concat([pf, cf, words(end - 7, 0)]))])));
  const removed = slide(textBox(record(4008, Buffer.from("Testo cancellato"))));
  const persist = id => record(1011, words(id, 4, 1, 256 + id, 0));
  const list = container(4080, persist(3), record(3999, words(0)), outlineTitle, persist(missingSlide ? 10 : 2));
  const notes = record(4080, Buffer.concat([persist(4), record(3999, words(1)), record(4008, Buffer.from("Note private"))]), 47);
  const store = container(1035, container(0xf000, container(0xf001, record(0xf007, Buffer.alloc(36)))));
  const document = container(1000, record(1001, words(5760, 4320, 0, 0, 0, 0, 0, 0, 0, 0)), store, notes, list);

  // Two edits. The latest one replaces the deleted content of slide 3.
  // Slide 2 and the document are resolved through the previous directory.
  const parts = [];
  let offset = 0;
  function put(part) {
    const start = offset;
    offset += part.length;
    parts.push(part);
    return start;
  }
  const docPos = put(document), secondPos = put(second), oldPos = put(removed);
  const oldDirectory = put(record(6002, words((3 << 20) | 1, docPos, secondPos, oldPos)));
  const oldEdit = put(record(4085, words(0, 0, 0, oldDirectory, 1, 4, 0)));
  const firstPos = put(first);
  const directory = put(record(6002, words((1 << 20) | 3, firstPos)));
  const edit = put(record(4085, words(0, 0, oldEdit, directory, 1, 4, 0)));
  const currentUser = record(4086, words(20, encrypted ? 0xf3d1c4df : 0xe391c05f, edit, 0x03f40000, 3, 8));
  const file = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(file, "PowerPoint Document", Buffer.concat(parts));
  XLSX.CFB.utils.cfb_add(file, "Current User", currentUser);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS0cAAAAASUVORK5CYII=", "base64");
  XLSX.CFB.utils.cfb_add(file, "Pictures", record(0xf01e, Buffer.concat([Buffer.alloc(17), png]), 0x6e00));
  return XLSX.CFB.write(file, { type: "buffer" });
}

function makeFormattedDoc() {
  const { execFileSync } = require("node:child_process");
  const source = "<html><body><h1>Titolo campione</h1><p>Testo <b>grassetto</b></p>"
    + "<table><tr><td>Prima cella</td><td>Seconda cella</td></tr></table></body></html>";
  return execFileSync("/usr/bin/textutil", ["-stdin", "-format", "html", "-convert", "doc", "-stdout",
    "-noload", "-nostore", "-strip"], { input: source, timeout: 5000 });
}

module.exports = { makeDoc, makeFormattedDoc, makePpt };
