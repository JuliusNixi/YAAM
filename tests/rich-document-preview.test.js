const assert = require("node:assert/strict");
const { test } = require("node:test");
const JSZip = require(require.resolve("jszip", { paths: [require.resolve("mammoth")] }));
const { parseDocument } = require("../engine/rendering/document-content.cjs");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS0cAAAAASUVORK5CYII=", "base64");

function odt(content, extra = {}, mimetype = "application/vnd.oasis.opendocument.text") {
  const zip = new JSZip();
  zip.file("mimetype", mimetype);
  zip.file("content.xml", content);
  for (const [name, bytes] of Object.entries(extra)) zip.file(name, bytes);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

const ODT_NS = `xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:xlink="http://www.w3.org/1999/xlink"`;

test("RTF preview keeps readable text and basic emphasis without destinations or active markup", async () => {
  const source = String.raw`{\rtf1\ansi\ansicpg1252\uc1{\fonttbl{\f7 SecretFont;}}{\*\generator hidden}\b Ciao\b0 \u224? caf\'e9 {\field{\*\fldinst HYPERLINK "http://evil.test"}{\fldrslt link}}\par Seconda <script>\bin6 ABCDEF tail}`;
  const result = await parseDocument({ extension: "rtf", bytes: Buffer.from(source, "latin1") });
  assert.equal(result.kind, "html");
  assert.match(result.html, /<strong>Ciao<\/strong>/);
  assert.match(result.html, /à/);
  assert.match(result.html, /café/);
  assert.match(result.html, /link/);
  assert.match(result.html, /Seconda/);
  assert.match(result.html, /tail/);
  assert.match(result.html, /&lt;script&gt;/);
  assert.doesNotMatch(result.html, /SecretFont|hidden|evil\.test|ABCDEF|<script|href=|javascript:/i);
  assert.equal(result.noticeKey, "This preview may differ from the original document layout.");
});

test("RTF resolves indexed fonts and colors, restores grouped runs and resets paragraphs", async () => {
  const source = String.raw`{\rtf1\deff7{\fonttbl{\f2\fswiss Arial;}{\f7\fmodern Courier New;}}{\colortbl;\red250\green10\blue20;\red255\green240\blue0;}\qc\fs27\cf1\ul\strike Heading{\f2\fs20\cf0\highlight2\strike0\ulnone Inner}End\par\pard\plain Body}`;
  const {html} = await parseDocument({extension:"rtf", bytes:Buffer.from(source)});
  const {JSDOM} = require("jsdom");
  const doc = JSDOM.fragment(html);
  const [heading, body] = doc.querySelectorAll("p");
  assert.equal(heading.style.textAlign, "center");
  for (const run of [heading.firstElementChild, heading.lastElementChild]) {
    assert.match(run.style.fontFamily, /Courier New/);
    assert.equal(run.style.fontSize, "13.5pt");
    assert.equal(run.style.color, "rgb(250, 10, 20)");
    assert.ok(run.querySelector("u s"));
  }
  const inner = heading.children[1];
  assert.equal(inner.textContent, "Inner");
  assert.equal(inner.children.length, 0);
  assert.match(inner.style.fontFamily, /Arial/);
  assert.equal(inner.style.fontSize, "10pt");
  assert.equal(inner.style.color, "");
  assert.equal(inner.style.backgroundColor, "rgb(255, 240, 0)");
  assert.equal(body.style.textAlign, "");
  assert.equal(body.textContent, "Body");
  assert.match(body.firstChild.style.fontFamily, /Courier New/);
  assert.equal(body.firstChild.style.fontSize, "");
  assert.equal(body.firstChild.style.color, "");
});

test("RTF inherits named styles and preserves explicit dark ink on unpainted paper", async () => {
  const source = String.raw`{\rtf1{\colortbl;\red0\green0\blue0;\red255\green240\blue0;}{\stylesheet{\s4\qc\fs40 Base;}{\s8\sbasedon4\cf1 Heading;}{\*\cs2\highlight2 Mark;}}\pard\s8 Heading {\cs2 marked}}`;
  const {html} = await parseDocument({extension:"rtf", bytes:Buffer.from(source)});
  const {JSDOM} = require("jsdom");
  const page = JSDOM.fragment(html).querySelector('article');
  assert.ok(page.hasAttribute('data-light-paper'));
  const paragraph = page.querySelector('p');
  assert.equal(paragraph.style.textAlign, 'center');
  assert.equal(paragraph.firstElementChild.style.fontSize, '20pt');
  assert.equal(paragraph.firstElementChild.style.color, 'rgb(0, 0, 0)');
  assert.equal(paragraph.lastElementChild.style.backgroundColor, 'rgb(255, 240, 0)');
  assert.equal(paragraph.textContent, 'Heading marked');
});

test("RTF rejects files that are not RTF and ignores binary control data", async () => {
  await assert.rejects(parseDocument({ extension: "rtf", bytes: Buffer.from("Hello plain text!!") }), { code: "DOCUMENT_INVALID" });
  await assert.rejects(parseDocument({ extension: "RTF", bytes: Buffer.from("{\\rtf1\\ansi{\\fonttbl{\\f0 OnlyFont;}}}") }), { code: "DOCUMENT_INVALID" });
});

test("ODT preview keeps headings, emphasis, lists, tables and embedded images", async () => {
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content ${ODT_NS}>
  <office:automatic-styles>
    <style:style style:name="Bold" style:family="text"><style:text-properties fo:font-weight="bold" fo:font-style="italic"/></style:style>
    <text:list-style style:name="Numbering"><text:list-level-style-number text:level="1"/></text:list-style>
  </office:automatic-styles>
  <office:body><office:text>
    <text:h text:outline-level="1">Titolo ODT</text:h>
    <text:p>Ciao <text:span text:style-name="Bold">mondo</text:span> &lt;script&gt;alert(1)&lt;/script&gt;</text:p>
    <text:list text:style-name="Numbering"><text:list-item><text:p>Uno</text:p></text:list-item></text:list>
    <table:table><table:table-row><table:table-cell><text:p>Cella</text:p></table:table-cell><table:table-cell table:number-columns-repeated="100000"/><table:table-cell table:number-columns-repeated="200"><text:p>X</text:p></table:table-cell></table:table-row></table:table>
    <text:p><draw:frame><draw:image xlink:href="Pictures/pixel.png"/></draw:frame><draw:image xlink:href="http://evil.test/a.png"/><draw:image xlink:href="../secret.png"/></text:p>
  </office:text></office:body>
</office:document-content>`;
  const result = await parseDocument({ extension: "odt", bytes: await odt(content, { "Pictures/pixel.png": PNG }) });
  assert.equal(result.kind, "html");
  assert.match(result.html, /<h1>Titolo ODT<\/h1>/);
  assert.match(result.html, /<strong><em>mondo<\/em><\/strong>/);
  assert.match(result.html, /<ol><li><p>Uno<\/p><\/li><\/ol>/);
  assert.match(result.html, /<td><p>Cella<\/p><\/td>/);
  assert.ok(result.html.includes(`data:image/png;base64,${PNG.toString("base64")}`));
  assert.match(result.html, /&lt;script&gt;/);
  assert.equal(result.truncated, true);
  assert.equal(result.noticeKey, "This preview may differ from the original document layout.");
  assert.doesNotMatch(result.html, /<script|href=|evil\.test|\.\.\/secret|javascript:|file:/i);
  assert.ok(result.html.length < 20000);
});

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

async function docx(body) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", `<w:document xmlns:w="${WORD}"><w:body>${body}</w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("DOCX preview keeps colors, type size and page breaks", async () => {
  const body = `<w:p><w:r><w:t>Pagina uno</w:t></w:r></w:p><w:p><w:r><w:lastRenderedPageBreak/><w:rPr><w:b/><w:color w:val="C00000"/><w:sz w:val="48"/><w:highlight w:val="yellow"/></w:rPr><w:t>Pagina due</w:t></w:r></w:p><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>Centrato</w:t></w:r></w:p>`;
  const result = await parseDocument({ extension: "docx", bytes: await docx(body) });
  assert.match(result.html, /Pagina uno/);
  assert.match(result.html, /<hr[^>]*>/);
  assert.match(result.html, /Pagina due/);
  assert.match(result.html, /color:#C00000/i);
  assert.match(result.html, /font-size:24pt/);
  assert.match(result.html, /background-color:#ffff00/i);
  assert.match(result.html, /<strong>Pagina due<\/strong>/);
  assert.match(result.html, /text-align:center/);
  assert.match(result.html, /Centrato/);
  assert.doesNotMatch(result.html, /<script|javascript:|url\(/i);
  const index = result.html.indexOf("Pagina uno");
  const rule = result.html.search(/<hr/i);
  const second = result.html.indexOf("Pagina due");
  assert.ok(index < rule && rule < second);
});

async function styledSheet() {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dati" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file("xl/styles.xml", `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><color rgb="FF000000"/><name val="Calibri"/></font><font><b/><sz val="16"/><color rgb="FFC00000"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF92D050"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs></styleSheet>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Nome</t></is></c><c r="B1" s="1" t="inlineStr"><is><t>Valore</t></is></c></row></sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("XLSX preview keeps cell color, fill and emphasis", async () => {
  const result = await parseDocument({ extension: "xlsx", bytes: await styledSheet() });
  assert.equal(result.kind, "spreadsheet");
  assert.equal(result.sheets[0].rows[0][0], "Nome");
  assert.equal(result.sheets[0].rows[0][1].text, "Valore");
  assert.match(result.sheets[0].rows[0][1].style, /color:#C00000/i);
  assert.match(result.sheets[0].rows[0][1].style, /background-color:#92D050/i);
  assert.match(result.sheets[0].rows[0][1].style, /font-weight:700/);
  assert.match(result.sheets[0].rows[0][1].style, /font-size:16pt/);
  assert.doesNotMatch(result.sheets[0].rows[0][1].style, /url\(|expression|javascript/i);
});

test("ODT combines defaults, named parents, direct formatting and character overrides", async () => {
  const styles = `<office:document-styles ${ODT_NS} xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">
    <office:font-face-decls><style:font-face style:name="BodyFont" svg:font-family="'Liberation Serif'" style:font-family-generic="roman"/></office:font-face-decls>
    <office:styles>
      <style:default-style style:family="paragraph"><style:text-properties style:font-name="BodyFont" fo:font-size="12pt"/></style:default-style>
      <style:style style:name="Base" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/><style:text-properties fo:font-size="200%"/></style:style>
      <style:style style:name="Title" style:family="paragraph" style:parent-style-name="Base"/>
      <style:style style:name="Title" style:family="text"><style:text-properties fo:font-weight="normal" fo:color="#008855" fo:background-color="transparent"/></style:style>
    </office:styles></office:document-styles>`;
  const content = `<office:document-content ${ODT_NS}><office:automatic-styles>
    <style:style style:name="P1" style:family="paragraph" style:parent-style-name="Title">
      <style:text-properties fo:font-weight="bold" fo:color="#bb1122" fo:background-color="#ffff00"/>
    </style:style></office:automatic-styles><office:body><office:text>
    <text:p text:style-name="P1">Heading<text:span text:style-name="Title">Override</text:span></text:p>
    <text:p/><text:p>Body</text:p></office:text></office:body></office:document-content>`;
  const {html} = await parseDocument({extension:"odt", bytes:await odt(content, {"styles.xml":styles})});
  const paragraphs = [...html.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)];
  assert.equal(paragraphs.length, 3);
  assert.match(paragraphs[0][1], /text-align:center/);
  assert.match(paragraphs[0][1], /font-size:24pt/);
  assert.match(paragraphs[0][1], /color:#bb1122/);
  assert.doesNotMatch(paragraphs[0][1], /background-color/);
  assert.match(paragraphs[0][2], /background-color:#ffff00[^>]*><strong>Heading<\/strong><\/span>/);
  assert.match(paragraphs[0][2], /color:#008855[^>]*>Override<\/span>/);
  assert.match(paragraphs[1][2], /^<br\s*\/?>$/);
  assert.match(paragraphs[2][1], /Liberation Serif/);
  assert.match(paragraphs[2][1], /font-size:12pt/);
});

test("ODT rejects foreign containers, external markup and mismatched MIME types", async () => {
  const text = `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${ODT_NS}><office:body><office:text><text:p>Nota</text:p></office:text></office:body></office:document-content>`;
  await assert.rejects(parseDocument({ extension: "odt", bytes: await odt(text, {}, "application/vnd.oasis.opendocument.spreadsheet") }), { code: "DOCUMENT_INVALID" });
  const hostile = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY x SYSTEM "file:///etc/passwd">]><office:document-content ${ODT_NS}><office:body><office:text><text:p>&x;</text:p></office:text></office:body></office:document-content>`;
  await assert.rejects(parseDocument({ extension: "odt", bytes: await odt(hostile) }), { code: "DOCUMENT_INVALID" });
  await assert.rejects(parseDocument({ extension: "odt", bytes: Buffer.from("not a zip file!!") }), { code: "DOCUMENT_INVALID" });
});
