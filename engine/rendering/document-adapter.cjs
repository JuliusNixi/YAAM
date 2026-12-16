// Bundled Office, image and PDF codecs, invoked only by the Python engine.
// Receives bytes on stdin, never model-supplied executable code or paths.
const fs = require('node:fs');
(async () => {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  const bytes = Buffer.from(payload.bytes, 'base64');
  async function imagePreview() {
    const {decodeImageInWorker, imageFormat} = require('../../src/main/image-preview-decoder');
    const thumbnail = payload.thumbnail === true;
    const output = await decodeImageInWorker({bytes, size:thumbnail ? 96 : 1600, preserveAnimation:!thumbnail});
    return {src: 'data:image/' + imageFormat(output) + ';base64,' + output.toString('base64')};
  }
  const value = payload.op === 'pdf'
    ? await require('./pdf-preview.cjs').renderPdf({bytes, page:payload.page, thumbnail:payload.thumbnail})
    : payload.op === 'image'
    ? await imagePreview()
    : payload.extension === 'ttf' || payload.extension === 'otf'
    ? require('./font-preview.cjs').fontPreview(bytes, payload.thumbnail === true)
    : await require('./document-content.cjs').parseDocument({extension:payload.extension, firstOnly:payload.firstOnly,
      slideLabel:payload.slideLabel, htmlLimit:payload.htmlLimit, bytes});
  process.stdout.write(JSON.stringify({ok:true, value}));
})().catch(error => { process.stdout.write(JSON.stringify({ok:false, code:error.code || 'DOCUMENT_INVALID'})); process.exitCode = 1; });
