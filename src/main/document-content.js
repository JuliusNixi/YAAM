// Compatibility entry point; Python owns the reusable conversion pipeline.
const {renderDocument} = require('./content-renderer');
const {LIMITS} = require('../../engine/rendering/document-content.cjs');
async function parseDocument(payload) {
  if (!Buffer.isBuffer(payload?.bytes)) throw Object.assign(new Error('Invalid document bytes'), {code:'DOCUMENT_INVALID'});
  if (payload.bytes.length > LIMITS.inputBytes) throw Object.assign(new Error('Document exceeds preview limit'), {code:'DOCUMENT_TOO_LARGE'});
  const result = await renderDocument(payload);
  if (!result.ok) throw Object.assign(new Error(result.detail || 'Invalid document'), {code:/^DOCUMENT_/.test(result.detail || '') ? result.detail : 'DOCUMENT_INVALID'});
  return result.value;
}
module.exports = {parseDocument, LIMITS};
