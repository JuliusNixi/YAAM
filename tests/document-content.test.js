const assert = require("node:assert/strict");
const { test } = require("node:test");
const XLSX = require("xlsx");
const JSZip = require(require.resolve("jszip", { paths: [require.resolve("mammoth")] }));
const { parseDocument, LIMITS } = require("../src/main/document-content");

const XML = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS0cAAAAASUVORK5CYII=", "base64");

async function makeDocx(body, relationships = "", extra = {}) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="office" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<w:document xmlns:w="${XML}" xmlns:r="${REL}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body}</w:body></w:document>`);
  zip.file("word/styles.xml", `<w:styles xmlns:w="${XML}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`);
  zip.file("word/_rels/document.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`);
  for (const [name, content] of Object.entries(extra)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const { makeDoc, makeFormattedDoc, makePpt } = require("./fixtures/office-binary.cjs");

function workbookBytes(bookType, sheets) {
  const workbook = XLSX.utils.book_new();
  for (const [name, sheet] of sheets) XLSX.utils.book_append_sheet(workbook, sheet, name);
  return XLSX.write(workbook, { type: "buffer", bookType, compression: true });
}

const paragraph = text => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const drawing = (id, external = false) => `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="Image" descr="Test image"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:${external ? "link" : "embed"}="${id}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

test("DOCX keeps headings, emphasis, tables and embedded images as inert readable HTML", async () => {
  const body = '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Titolo città</w:t></w:r></w:p>'
    + '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Importante</w:t></w:r><w:r><w:t xml:space="preserve"> &lt;script&gt;test&lt;/script&gt;</w:t></w:r></w:p>'
    + `<w:tbl><w:tr><w:tc>${paragraph("Prodotto")}</w:tc><w:tc>${paragraph("Costo")}</w:tc></w:tr></w:tbl>` + drawing("image");
  const bytes = await makeDocx(body, `<Relationship Id="image" Type="${REL}/image" Target="media/pixel.png"/>`, { "word/media/pixel.png": PNG });
  const original = Buffer.from(bytes);
  const result = await parseDocument({ extension: ".DOCX", bytes });
  assert.equal(result.kind, "html");
  assert.match(result.html, /<h1>Titolo città<\/h1>/);
  assert.match(result.html, /<strong>Importante<\/strong>/);
  assert.match(result.html, /<table>.*Prodotto.*Costo.*<\/table>/);
  assert.match(result.html, /&lt;script&gt;test&lt;\/script&gt;/);
  assert.ok(result.html.includes(`data:image/png;base64,${PNG.toString("base64")}`));
  assert.equal(result.truncated, false);
  assert.equal(result.noticeKey, "This preview may differ from the original document layout.");
  assert.deepEqual(bytes, original);
});

test("DOCX keeps cell and text colors together across headers, merges and nested tables", async () => {
  const fill = hex => `<w:shd w:val="clear" w:fill="${hex}"/>`;
  const header = '<w:tblStylePr w:type="firstRow"><w:rPr><w:color w:val="FFFFFF"/></w:rPr>'
    + `<w:tcPr>${fill("203864")}</w:tcPr></w:tblStylePr>`;
  const styles = `<w:styles xmlns:w="${XML}"><w:style w:type="table" w:styleId="Base">${header}</w:style>`
    + '<w:style w:type="table" w:styleId="Report"><w:basedOn w:val="Base"/></w:style></w:styles>';
  const tablePr = '<w:tblPr><w:tblStyle w:val="Report"/><w:tblLook w:firstRow="1"/></w:tblPr>';
  const city = '<w:p><w:r><w:rPr><w:color w:val="000000"/></w:rPr><w:t>Città</w:t></w:r></w:p>';
  const nested = `<w:tbl><w:tr><w:tc><w:tcPr>${fill("FFFFFF")}</w:tcPr>${paragraph("Nested")}</w:tc></w:tr></w:tbl>`;
  const body = `<w:tbl>${tablePr}<w:tr><w:trPr><w:tblHeader/></w:trPr>`
    + `<w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${paragraph("Codice")}</w:tc>`
    + `<w:tc><w:tcPr><w:vMerge w:val="restart"/>${fill("C5D3F5")}</w:tcPr>${city}</w:tc></w:tr>`
    + `<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/>${fill("DDEEFF")}</w:tcPr>${nested}</w:tc>`
    + '<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>';
  const bytes = await makeDocx(body, "", {"word/styles.xml": styles});
  const {html} = await parseDocument({extension: "docx", bytes});
  const {DOMParser} = require("@xmldom/xmldom");
  const document = new DOMParser().parseFromString(`<body>${html}</body>`, "text/xml");
  const [code, cityCell] = Array.from(document.getElementsByTagName("th"));
  const [outer, inner] = Array.from(document.getElementsByTagName("td"));
  assert.equal(code.getAttribute("colspan"), "2");
  assert.equal(code.textContent, "Codice");
  assert.match(code.getAttribute("style") || "", /background-color:#203864/i);
  assert.match(code.getAttribute("style"), /(?:^|;)color:#ffffff/i);
  assert.equal(cityCell.getAttribute("rowspan"), "2");
  assert.match(cityCell.getAttribute("style"), /background-color:#C5D3F5/i);
  assert.match(cityCell.getElementsByTagName("span")[0].getAttribute("style"), /color:#000000/);
  assert.match(outer.getAttribute("style"), /background-color:#DDEEFF/i);
  assert.match(inner.getAttribute("style"), /background-color:#FFFFFF/i);
});

test("DOCX resolves theme shading and respects a disabled header style", async () => {
  const styles = `<w:styles xmlns:w="${XML}"><w:style w:type="table" w:styleId="Report"><w:tblStylePr w:type="firstRow">`
    + '<w:tcPr><w:shd w:val="clear" w:themeFill="accent1"/></w:tcPr></w:tblStylePr></w:style></w:styles>';
  const theme = '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme>'
    + '<a:accent1><a:srgbClr val="203864"/></a:accent1><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>'
    + '</a:clrScheme></a:themeElements></a:theme>';
  const table = '<w:tbl><w:tblPr><w:tblStyle w:val="Report"/><w:tblLook w:val="0020" w:firstRow="0"/></w:tblPr><w:tr>'
    + `<w:tc>${paragraph("Plain")}</w:tc>`
    + `<w:tc><w:tcPr><w:shd w:val="clear" w:themeFill="dark1" w:themeFillTint="80"/></w:tcPr>${paragraph("Tinted")}</w:tc>`
    + `<w:tc><w:tcPr><w:shd w:val="clear" w:fill="FFFFCC" w:themeFill="accent1"/></w:tcPr>${paragraph("Dark")}</w:tc></w:tr></w:tbl>`;
  const bytes = await makeDocx(table, "", {"word/styles.xml":styles, "word/theme/theme1.xml":theme});
  const {html} = await parseDocument({extension:"docx", bytes});
  assert.ok(html.includes("<td><p>Plain</p></td>"));
  assert.match(html, /background-color:#7f7f7f;color:#000000"><p>Tinted/i);
  assert.match(html, /background-color:#203864;color:#ffffff"><p>Dark/i);
});

test("DOCX removes all hyperlink targets and external images while preserving their visible text", async () => {
  const targets = ["javascript:alert(1)", "https://example.test/track", "file:///private/secret.png", "../relative.html"];
  const links = targets.map((_target, i) => `<w:p><w:hyperlink r:id="link${i}"><w:r><w:t>Link ${i}</w:t></w:r></w:hyperlink></w:p>`).join("");
  const rels = targets.map((target, i) => `<Relationship Id="link${i}" Type="${REL}/hyperlink" Target="${target}" TargetMode="External"/>`).join("")
    + `<Relationship Id="outside" Type="${REL}/image" Target="file:///private/secret.png" TargetMode="External"/>`;
  const result = await parseDocument({ extension: "docx", bytes: await makeDocx(links + drawing("outside", true), rels) });
  for (let i = 0; i < targets.length; i += 1) assert.ok(result.html.includes(`Link ${i}`));
  assert.doesNotMatch(result.html, /href=|src=|javascript:|file:|https:|iframe|object|embed/i);
});

test("DOCX ignores embedded style maps that attempt to generate active tags", async () => {
  const bytes = await makeDocx(paragraph("Safe content"), "", { "mammoth/style-map": "p => script:fresh" });
  const result = await parseDocument({ extension: "docx", bytes });
  assert.match(result.html, /<p>Safe content<\/p>/);
  assert.doesNotMatch(result.html, /<script/);
});

test("legacy DOC extracts real Unicode and multiline text without a native converter", async () => {
  const bytes = makeDoc("Documento: “caffè”, città e 日本語.\rSecondo paragrafo.\r");
  const result = await parseDocument({ extension: "doc", bytes });
  assert.deepEqual(result, { kind: "text", text: "Documento: “caffè”, città e 日本語.\nSecondo paragrafo.\n", truncated: false,
    noticeKey: "This is a text preview. The original document layout may differ." });
});

test("binary DOC retains title size, bold and the table grid on macOS", { skip: process.platform !== "darwin" }, async () => {
  const bytes = makeFormattedDoc();
  assert.equal(bytes.subarray(0, 8).toString("hex"), "d0cf11e0a1b11ae1");
  const { html } = await parseDocument({ extension: "doc", bytes });
  assert.match(html, /font-size:24pt[^>]*><b>Titolo campione<\/b>/);
  assert.match(html, /<b>grassetto<\/b>/);
  assert.match(html, /<table>[\s\S]*<tr>[\s\S]*<td>[\s\S]*Prima cella[\s\S]*<td>[\s\S]*Seconda cella[\s\S]*<\/table>/);
});

test("binary XLS retains a BIFF8 solid cell fill", async () => {
  const book = workbookBytes("biff8", [["Dati", XLSX.utils.aoa_to_sheet([["Colore"]])]]);
  const cfb = XLSX.CFB.read(book, { type: "buffer" });
  const stream = XLSX.CFB.find(cfb, "/Workbook").content;
  for (let at = 0; at + 4 <= stream.length;) {
    const type = stream.readUInt16LE(at), size = stream.readUInt16LE(at + 2);
    const start = at + 4;
    if (type === 0xe0 && size === 20 && !(stream.readUInt16LE(start + 4) & 4)) {
      stream.writeUInt32LE(1 << 26, start + 14); // XF.flFillPat = solid
      stream.writeUInt16LE(10, start + 18); // standard palette red
    }
    at = start + size;
  }
  const bytes = XLSX.CFB.write(cfb, { type: "buffer" });
  const cell = (await parseDocument({extension: "xls", bytes})).sheets[0].rows[0][0];
  assert.equal(cell.text, "Colore");
  assert.match(cell.style, /background-color:#ff0000/i);
});

test("binary PPT renders current slides in presentation order with positioned text", async () => {
  const result = await parseDocument({ extension: ".PPT", bytes: makePpt() });
  assert.equal(result.kind, "html");
  assert.equal(result.truncated, false);
  assert.match(result.html, /Prima diapositiva: caffè.*Seconda<\/span> diapositiva 東京 &lt;b&gt;testo&lt;\/b&gt;/);
  assert.match(result.html, /<section[^>]*background-color:#faf0dc/);
  assert.match(result.html, /<div style="[^"]*background-color:#c06040"><\/div>/);
  assert.match(result.html, /font-weight:700;font-style:italic;font-size:2\.500cqw;color:#993366">Seconda<\/span>/);
  assert.match(result.html, /left:25\.000%;top:12\.500%;width:50\.000%;height:25\.000%/);
  assert.equal((result.html.match(/<section /g) || []).length, 2);
  assert.ok(result.html.includes("data:image/png;base64," + PNG.toString("base64")));
  assert.doesNotMatch(result.html, /Testo cancellato|Note private/);
  for (const bytes of [makePpt({ encrypted: true }), makePpt({ missingSlide: true }), makeDoc("Hello")]) {
    await assert.rejects(parseDocument({extension: "ppt", bytes}), {code: "DOCUMENT_INVALID"});
  }
});

test("legacy DOC detects Word-readable HTML and removes executable and external content", async () => {
  const bytes = Buffer.from('\ufeff<!DOCTYPE html><html><head><title>Hidden title</title><link rel="stylesheet" href="https://example.test/x"></head>'
    + '<body onload="attack()"><h1>Caffè 日本語</h1><p><b>Visible</b> <a href="file:///private/data">label</a></p>'
    + '<table><tr><td>Cell</td></tr></table><script>attack()</script><img src="https://example.test/pixel">'
    + '<iframe src="file:///private/data">hidden</iframe><style>body{background:url(https://example.test)}</style></body></html>');
  const original = Buffer.from(bytes);
  const result = await parseDocument({ extension: "doc", bytes });
  assert.equal(result.kind, "html");
  assert.match(result.html, /<h1>Caffè 日本語<\/h1>/);
  assert.match(result.html, /<b>Visible<\/b>/);
  assert.match(result.html, /<td>Cell<\/td>/);
  assert.doesNotMatch(result.html, /script|iframe|attack|hidden|title|onload|href|src=|https:|file:/i);
  assert.deepEqual(bytes, original);
});

test("legacy names detect validated OOXML contents and retain document family checks", async () => {
  const word = await makeDocx(paragraph("Document in DOCX container"));
  const excel = workbookBytes("xlsx", [["Dati", XLSX.utils.aoa_to_sheet([["Caffè", 42]])]]);
  assert.match((await parseDocument({ extension: "doc", bytes: word })).html, /Document in DOCX container/);
  assert.deepEqual((await parseDocument({ extension: "xls", bytes: excel })).sheets[0].rows, [["Caffè", "42"]]);
  for (const [extension, bytes] of [["doc", excel], ["xls", word]]) {
    await assert.rejects(parseDocument({ extension, bytes }), { code: "DOCUMENT_INVALID" });
  }
});

test("legacy HTML respects embedded image budgets and keeps small raster images", async () => {
  const oversized = Buffer.alloc(LIMITS.imageBytes + 1).toString('base64');
  const bytes = Buffer.from(`<html><body><p>Visible</p><img src="data:image/png;base64,${PNG.toString('base64')}"><img src="data:image/png;base64,${oversized}"></body></html>`);
  const result = await parseDocument({ extension: "doc", bytes });
  assert.equal(result.truncated, true);
  assert.equal((result.html.match(/<img /g) || []).length, 1);
  assert.ok(result.html.includes(PNG.toString('base64')));
});

for (const format of ["xlml", "html"]) {
  test(`legacy XLS detects ${format} tables, Unicode and worksheets without changing bytes`, async () => {
    const bytes = workbookBytes(format, [["Dati", XLSX.utils.aoa_to_sheet([["Nome", "Valore"], ["Caffè 東京", 42]])]]);
    const original = Buffer.from(bytes);
    const result = await parseDocument({ extension: "xls", bytes });
    assert.equal(result.kind, "spreadsheet");
    assert.deepEqual(result.sheets[0].rows, [["Nome", "Valore"], ["Caffè 東京", "42"]]);
    assert.deepEqual(bytes, original);
  });
}

test("legacy text variants honor UTF-16 BOM and ignore HTML scripts, links and tracking images", async () => {
  const source = '<html><head><title>Title</title></head><body><table><tr><td>Città</td><td>42</td></tr></table>'
    + '<script>attack()</script><img src="https://example.test"><iframe src="file:///private/data"></iframe></body></html>';
  const bytes = Buffer.from('\ufeff' + source, 'utf16le');
  const bigEndian = Buffer.from(bytes).swap16();
  for (const encoded of [bytes, bigEndian]) {
    assert.deepEqual((await parseDocument({ extension: "xls", bytes: encoded })).sheets[0].rows, [["Città", "42"]]);
    assert.match((await parseDocument({ extension: "doc", bytes: encoded })).html, /Città/);
  }
});

test("legacy recognition rejects arbitrary text, entity declarations and HTML under modern extensions", async () => {
  for (const extension of ["doc", "xls"]) for (const source of [
    'Not an Office document', '<script>not a document</script>', '<html>bad\u0000data</html>',
    '<!DOCTYPE html [<!ENTITY leak SYSTEM "file:///private/data">]><html>&leak;</html>',
    '<Workbook xmlns="wrong"><Worksheet>invalid</Worksheet></Workbook>',
  ]) await assert.rejects(parseDocument({ extension, bytes: Buffer.from(source) }), { code: "DOCUMENT_INVALID" });
  for (const extension of ["docx", "xlsx"]) {
    await assert.rejects(parseDocument({ extension, bytes: Buffer.from('<html><table><tr><td>x</td></tr></table></html>') }), { code: "DOCUMENT_INVALID" });
  }
});

test("legacy XLS HTML bounds table spans and renders only visible text", async () => {
  const bytes = Buffer.from('<table><tr><td colspan="999999999">First</td></tr><tr><td>Next</td><td><a href="javascript:attack()">Label</a><script>bad()</script></td></tr></table>');
  const result = await parseDocument({ extension: "xls", bytes });
  assert.equal(result.truncated, true);
  assert.equal(result.sheets[0].rows[1][1], 'Label');
  assert.ok(result.sheets[0].rows.every(row => row.length <= LIMITS.columns));
  assert.doesNotMatch(JSON.stringify(result), /javascript:|attack|bad\(/);
});

for (const extension of ["xls", "xlsx"]) {
  test(`${extension.toUpperCase()} preserves sheets, Unicode and number formats while exposing only cached values`, async () => {
    const data = XLSX.utils.aoa_to_sheet([["Nome", "Valore"], ["Prezzo", 1234.5], ["Rapporto", 0.25], ["Calcolo", 6], ["Data", 45292], ["Link", "Etichetta"]]);
    data.B2.z = '"€"#,##0.00'; data.B3.z = "0.0%"; data.B4.f = "SUM(1,5)"; data.B5.z = "yyyy-mm-dd";
    data.B6.l = { Target: "javascript:alert(1)" };
    const bytes = workbookBytes(extension, [["Riepilogo", data], ["Città", XLSX.utils.aoa_to_sheet([["東京", "caffè"]])]]);
    const result = await parseDocument({ extension, bytes });
    assert.equal(result.kind, "spreadsheet");
    assert.equal(result.truncated, false);
    assert.deepEqual(result.sheets.map(sheet => sheet.name), ["Riepilogo", "Città"]);
    assert.deepEqual(result.sheets[0].rows, [["Nome", "Valore"], ["Prezzo", "€1,234.50"], ["Rapporto", "25.0%"], ["Calcolo", "6"], ["Data", "2024-01-01"], ["Link", "Etichetta"]]);
    assert.deepEqual(result.sheets[1].rows, [["東京", "caffè"]]);
    assert.doesNotMatch(JSON.stringify(result), /SUM\(|javascript:|vbaraw|Target/);
  });
}

test("spreadsheet preview bounds rows, columns and total cells without expanding a huge declared range", async () => {
  const zip = await JSZip.loadAsync(workbookBytes("xlsx", [["Large", XLSX.utils.aoa_to_sheet([["First"]])], ["Following", XLSX.utils.aoa_to_sheet([["Next"]])]]));
  const worksheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
  zip.file("xl/worksheets/sheet1.xml", worksheet.replace(/<dimension[^>]*\/>/, '<dimension ref="A1:XFD1048576"/>')
    .replace("</sheetData>", '<row r="1048576"><c r="XFD1048576" t="str"><v>Outside preview</v></c></row></sheetData>'));
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const result = await parseDocument({ extension: "xlsx", bytes });
  assert.equal(result.truncated, true);
  assert.equal(result.sheets[0].rows[0][0], "First");
  assert.ok(result.sheets.every(sheet => sheet.rows.length <= LIMITS.rows && sheet.rows.every(row => row.length <= LIMITS.columns)));
  assert.ok(result.sheets.reduce((count, sheet) => count + sheet.rows.reduce((n, row) => n + row.length, 0), 0) <= LIMITS.cells);
  assert.deepEqual(result.sheets.map(sheet => sheet.name), ["Large", "Following"]);
});

test("merged cells extend beyond populated cells but stay within the preview budget", async () => {
  const sheet = XLSX.utils.aoa_to_sheet([["Title"]]);
  sheet["!merges"] = ["A1:XFD1048576", "B1:C1"].map(ref => XLSX.utils.decode_range(ref));
  const result = await parseDocument({ extension: "xlsx", bytes: workbookBytes("xlsx", [["Merged", sheet]]) });
  const preview = result.sheets[0];
  assert.equal(result.truncated, true);
  assert.equal(preview.rows[0][0], "Title");
  assert.equal(preview.rows[0].length, LIMITS.columns);
  assert.equal(preview.rows.length, Math.min(LIMITS.rows, Math.floor(LIMITS.cells / LIMITS.columns)));
  assert.deepEqual(preview.merges, [[0, 0, preview.rows.length - 1, LIMITS.columns - 1]]);
});

test("spreadsheet preview limits sheet count and very long cell values", async () => {
  const sheets = Array.from({ length: LIMITS.sheets + 1 }, (_, i) => [`Sheet ${i}`, XLSX.utils.aoa_to_sheet([["a".repeat(LIMITS.cellChars + 5)]])]);
  const result = await parseDocument({ extension: "xlsx", bytes: workbookBytes("xlsx", sheets) });
  assert.equal(result.truncated, true);
  assert.equal(result.sheets.length, LIMITS.sheets);
  assert.equal(result.sheets[0].rows[0][0].length, LIMITS.cellChars);
});

test("DOCX truncates excessive text while keeping a closed, escaped HTML fragment", async () => {
  const bytes = await makeDocx(paragraph("a".repeat(LIMITS.textChars + 100)));
  const result = await parseDocument({ extension: "docx", bytes });
  assert.equal(result.truncated, true);
  assert.equal(result.html, `<p>${"a".repeat(LIMITS.textChars)}</p>`);
});

test("invalid signatures, malformed documents and unsupported formats fail predictably", async () => {
  for (const extension of ["doc", "docx", "xls", "xlsx"]) {
    await assert.rejects(parseDocument({ extension, bytes: Buffer.from("<script>not a document</script>") }), { code: "DOCUMENT_INVALID" });
    await assert.rejects(parseDocument({ extension, bytes: new Uint8Array(16) }), { code: "DOCUMENT_INVALID" });
  }
  await assert.rejects(parseDocument({ extension: "pdf", bytes: Buffer.from("%PDF-1.7") }), { code: "DOCUMENT_UNSUPPORTED" });
  await assert.rejects(parseDocument({ extension: "doc", bytes: Buffer.from("d0cf11e0a1b11ae10000000000000000", "hex") }), { code: "DOCUMENT_INVALID" });
  await assert.rejects(parseDocument({ extension: "docx", bytes: Buffer.from("504b0304000000000000000000000000", "hex") }), { code: "DOCUMENT_INVALID" });
});

test("input and archive expansion limits reject oversized documents before Office parsing", async () => {
  await assert.rejects(parseDocument({ extension: "doc", bytes: Buffer.alloc(LIMITS.inputBytes + 1) }), { code: "DOCUMENT_TOO_LARGE" });
  const zip = new JSZip();
  zip.file("word/document.xml", Buffer.alloc(LIMITS.expandedBytes + 1, 65));
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  assert.ok(bytes.length < 100000);
  await assert.rejects(parseDocument({ extension: "docx", bytes }), { code: "DOCUMENT_TOO_LARGE" });
});

test("forged ZIP expansion sizes and encrypted entries are rejected", async () => {
  const bytes = await makeDocx(paragraph("Content"));
  const forged = Buffer.from(bytes);
  for (let offset = 0; offset + 46 <= forged.length; offset += 1) {
    if (forged.readUInt32LE(offset) === 0x02014b50 && forged.readUInt32LE(offset + 24) > 0) {
      forged.writeUInt32LE(1, offset + 24); break;
    }
  }
  await assert.rejects(parseDocument({ extension: "docx", bytes: forged }), { code: "DOCUMENT_INVALID" });
  const encrypted = Buffer.from(bytes);
  for (let offset = 0; offset + 46 <= encrypted.length; offset += 1) {
    if (encrypted.readUInt32LE(offset) === 0x02014b50) { encrypted.writeUInt16LE(encrypted.readUInt16LE(offset + 8) | 1, offset + 8); break; }
  }
  await assert.rejects(parseDocument({ extension: "docx", bytes: encrypted }), { code: "DOCUMENT_INVALID" });
});
