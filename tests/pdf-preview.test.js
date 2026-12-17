const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {renderPdf} = require('../engine/rendering/pdf-preview.cjs');
const {makePdf} = require('./fixtures/pdf.cjs');

test('PDF.js renders distinct pages, extracts text and bounds raster dimensions', async () => {
  const bytes = makePdf({width:840, height:1190});
  const original = Buffer.from(bytes);
  const first = await renderPdf({bytes, page:-5});
  const last = await renderPdf({bytes, page:99});
  assert.equal(first.page, 1);
  assert.equal(last.page, 2);
  assert.equal(first.pages, 2);
  assert.match(first.text, /Prima pagina/);
  assert.match(last.text, /Seconda pagina/);
  assert.notEqual(first.src, last.src);
  const png = Buffer.from(first.src.slice('data:image/png;base64,'.length), 'base64');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.ok(png.readUInt32BE(16) <= 1600);
  assert.equal(png.readUInt32BE(20), 1600);
  assert.deepEqual(bytes, original);
});

test('PDF adapter stdout remains one JSON response even for malformed PDF bytes', () => {
  for (const bytes of [makePdf(), Buffer.from('%PDF-1.4\ninvalid')]) {
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../engine/rendering/document-adapter.cjs')], {
      input:JSON.stringify({op:'pdf', bytes:bytes.toString('base64'), page:1}), encoding:'utf8', timeout:20000,
      env:{...process.env, ELECTRON_RUN_AS_NODE:'1'},
    });
    const response = JSON.parse(result.stdout);
    assert.equal(response.ok, result.status === 0);
    if (response.ok) assert.match(response.value.text, /Prima pagina/);
    else assert.equal(response.code, 'DOCUMENT_INVALID');
  }
});

test('PDF fallback rejects unsupported inputs before parsing', async () => {
  for (const options of [
    {bytes:Buffer.from('not a PDF')}, {bytes:Buffer.alloc(32 * 1024 * 1024 + 1)},
    {bytes:makePdf(), page:NaN}, {bytes:makePdf(), page:'2'},
  ]) await assert.rejects(renderPdf(options), /Invalid PDF preview input/);
});
