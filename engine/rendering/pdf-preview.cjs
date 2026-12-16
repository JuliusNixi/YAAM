// Byte-only PDF.js fallback for an engine Python without PyMuPDF. The caller
// owns authorization, process isolation, the memory limit and the timeout.
const path = require('node:path');
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_DIMENSION = 1600;

async function renderPdf({bytes, page = 1, thumbnail = false}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES
    || !bytes.subarray(0, 1024).includes(Buffer.from('%PDF-')) || !Number.isSafeInteger(page)) {
    throw new Error('Invalid PDF preview input');
  }
  const library = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const base = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const loading = library.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: path.join(base, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(base, 'standard_fonts') + path.sep,
    wasmUrl: path.join(base, 'wasm') + path.sep,
    useWorkerFetch: false,
    useSystemFonts: false,
    isEvalSupported: false,
    enableXfa: false,
    maxImageSize: 40_000_000,
    canvasMaxAreaInBytes: MAX_DIMENSION ** 2 * 4,
    verbosity: 0, // stdout is reserved for the adapter's JSON response.
  });
  let sheet, canvas, factory;
  try {
    const document = await loading.promise;
    const number = Math.min(Math.max(page, 1), document.numPages);
    sheet = await document.getPage(number);
    const initial = sheet.getViewport({scale:1});
    if (![initial.width, initial.height].every(value => Number.isFinite(value) && value > 0)) {
      throw new Error('Invalid PDF page dimensions');
    }
    const limit = thumbnail ? 256 : MAX_DIMENSION;
    const scale = Math.min(2, limit / Math.max(initial.width, initial.height));
    const viewport = sheet.getViewport({scale});
    factory = document.canvasFactory;
    // Floating-point multiplication can yield 1600.0000000000002. Rounding up
    // must still respect the raster bound enforced by the MuPDF path.
    const dimension = value => Math.min(limit, Math.max(1, Math.ceil(value)));
    canvas = factory.create(dimension(viewport.width), dimension(viewport.height));
    await sheet.render({canvasContext:canvas.context, viewport}).promise;
    const text = thumbnail ? null : await sheet.getTextContent();
    return {
      src: 'data:image/png;base64,' + canvas.canvas.toBuffer('image/png').toString('base64'),
      page: number,
      pages: document.numPages,
      text: text ? text.items.map(item => (item.str || '') + (item.hasEOL ? '\n' : ' ')).join('').slice(0, 200000) : '',
    };
  } finally {
    if (canvas) factory.destroy(canvas);
    sheet?.cleanup();
    await loading.destroy();
  }
}

module.exports = {renderPdf};
