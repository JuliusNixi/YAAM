const CHUNK_BYTES = 64 * 1024;
const MAX_TEX_BYTES = 512 * 1024;

// Read only the requested portion, even for sparse/multi-GB files. The caller
// owns path authorization, descriptor lifetime and post-read identity checks.
async function readTextPreview(file, stat, options = {}, extension = '') {
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
  if (options?.version && options.version !== version) throw new Error('File changed during preview');
  const offset = options?.offset ?? 0;
  if (!stat.size && offset === 0 && ['txt','tex'].includes(extension)) return {kind:'text', text:'', truncated:false};
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= stat.size) throw new Error('Invalid preview offset');
  const renderTex = extension === 'tex' && offset === 0 && stat.size <= MAX_TEX_BYTES;
  const bytes = Buffer.alloc(renderTex ? stat.size : Math.min(CHUNK_BYTES, stat.size - offset));
  let read = 0;
  while (read < bytes.length) {
    const result = await file.read(bytes, read, bytes.length - read, offset + read);
    if (!result.bytesRead) throw new Error('File changed during preview');
    read += result.bytesRead;
  }
  if (renderTex) return require('./document-content').parseDocument({extension, bytes});
  let encoding = 'utf-8';
  if (extension === 'txt') {
    const prefix = offset ? Buffer.alloc(2) : bytes;
    if (offset) await file.read(prefix, 0, 2, 0);
    if (prefix[0] === 255 && prefix[1] === 254) encoding = 'utf-16le';
    if (prefix[0] === 254 && prefix[1] === 255) encoding = 'utf-16be';
  }
  const utf16 = encoding !== 'utf-8';
  if (utf16 && offset % 2) throw new Error('Invalid UTF-16 preview offset');
  const text = new TextDecoder(encoding, {fatal:true, ignoreBOM:offset > 0}).decode(bytes, {stream:offset + bytes.length < stat.size});
  if (text.includes('\0')) throw new Error('Invalid text');
  const bom = utf16 ? 2 : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const nextOffset = offset + (utf16 ? text.length * 2 : Buffer.byteLength(text)) + (offset === 0 ? bom : 0);
  if (stat.size <= CHUNK_BYTES) return {kind:'text', text, truncated:false};
  return {kind:'text-page', text, textPage:{text, offset, nextOffset, totalBytes:stat.size, version, hasMore:nextOffset < stat.size}};
}

module.exports = {readTextPreview, CHUNK_BYTES};
