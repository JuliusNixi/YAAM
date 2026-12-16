// Browser-native file previews. Each mounted page gets an unguessable origin;
// no HTTP server, Node integration, app preload, or filesystem-wide file: URL.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');

const SCHEME = 'yaam-preview';
const PRIVILEGES = { standard:true, secure:true, supportFetchAPI:true, corsEnabled:true, stream:true };
const POLICY = "default-src 'self' https: http: data: blob:; script-src 'self' https: http: data: blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' https: http: data: blob: 'unsafe-inline'; connect-src 'self' https: http: ws: wss: data: blob:; worker-src 'self' blob: data:; frame-src 'self' https: http:; object-src 'none'; base-uri 'self'; form-action 'self'";
const MIME = {html:'text/html',htm:'text/html',css:'text/css',js:'text/javascript',mjs:'text/javascript',json:'application/json',map:'application/json',wasm:'application/wasm',svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',avif:'image/avif',ico:'image/x-icon',woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',otf:'font/otf',mp4:'video/mp4',webm:'video/webm',mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',pdf:'application/pdf',txt:'text/plain',csv:'text/csv'};
const within = (root, target) => { const rel = path.relative(root, target); return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); };
const offlinePage = target => path.basename(path.dirname(target)) === 'YAAM-previews' && /^preview-.*\.html$/.test(path.basename(target));

function createHtmlPreviewProtocol({ getProjectRoot, authorizeFile }) {
  const tickets = new Map(), owners = new WeakSet(), sessions = new WeakSet();
  const current = ticket => tickets.get(ticket.id) === ticket && getProjectRoot() === ticket.project && !ticket.owner.isDestroyed();
  function release(owner, id) {
    const ticket = tickets.get(id);
    if (!ticket || ticket.owner !== owner) return;
    clearTimeout(ticket.expiry); tickets.delete(id);
    // Per-mount origins must not accumulate browser databases after a pane
    // closes. They never share storage with YAAM or another preview.
    if (ticket.document) void owner.session.clearStorageData?.({origin:`${SCHEME}://${id}`,
      storages:['localstorage','indexdb','cachestorage','serviceworkers']}).catch(() => {});
  }
  function clear(owner) { for (const ticket of tickets.values()) if (!owner || ticket.owner === owner) release(ticket.owner, ticket.id); }
  function valid(owner, url) {
    try { const parsed = new URL(url), ticket = tickets.get(parsed.hostname); return parsed.protocol === SCHEME + ':' && ticket?.owner === owner && current(ticket); }
    catch { return false; }
  }
  const headers = type => ({'Content-Type':type, 'Content-Security-Policy':POLICY, 'X-Content-Type-Options':'nosniff', 'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer'});
  async function handle(request) {
    let file;
    try {
      const url = new URL(request.url), ticket = tickets.get(url.hostname);
      if (!ticket || !current(ticket) || !ticket.document) return new Response(null, {status:410});
      if (!['GET','HEAD'].includes(request.method)) return new Response(null, {status:405});
      const name = decodeURIComponent(url.pathname);
      if (/[\\\u0000-\u001f\u007f]/.test(name)) return new Response(null, {status:403});
      // The document lives at its project-relative URL. This preserves ../,
      // CSS @import/url(), module graphs, workers and fetch without rewriting.
      const target = path.resolve(ticket.root, '.' + name);
      if (!within(ticket.root, target)) return new Response(null, {status:403});
      const real = await fs.realpath(target);
      if (!within(ticket.root, real)) return new Response(null, {status:403});
      const isDocument = real === ticket.source;
      const options = {conversationId:ticket.conversationId, attachment:isDocument && ticket.attachment};
      const allowed = await authorizeFile(ticket.owner, isDocument ? ticket.requestSource : real, options);
      if (!allowed?.ok || allowed.path !== real || !current(ticket)) return new Response(null, {status:403});
      file = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
      const stat = await file.stat();
      const latest = await fs.stat(real);
      if (!stat.isFile() || stat.dev !== latest.dev || stat.ino !== latest.ino || await fs.realpath(target) !== real || !current(ticket)) return new Response(null, {status:403});
      if (isDocument) {
        const body = request.method === 'HEAD' ? null : ticket.document;
        return new Response(body, {headers:headers('text/html; charset=utf-8')});
      }
      const responseHeaders = headers(MIME[path.extname(real).slice(1).toLowerCase()] || 'application/octet-stream');
      let start = 0, end = stat.size - 1, status = 200;
      const range = request.headers.get('range');
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (!match[1] && !match[2])) return new Response(null, {status:416});
        start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]));
        end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= stat.size) return new Response(null, {status:416, headers:{'Content-Range':`bytes */${stat.size}`}});
        responseHeaders['Content-Range'] = `bytes ${start}-${end}/${stat.size}`; status = 206;
      }
      responseHeaders['Accept-Ranges'] = 'bytes'; responseHeaders['Content-Length'] = String(Math.max(0, end - start + 1));
      if (request.method === 'HEAD' || !stat.size) return new Response(null, {status, headers:responseHeaders});
      const stream = file.createReadStream({start, end, autoClose:true}); file = null;
      return new Response(Readable.toWeb(stream), {status, headers:responseHeaders});
    } catch (error) { return new Response(null, {status:['ENOENT','ENOTDIR'].includes(error.code) ? 404 : 403}); }
    finally { await file?.close().catch(() => {}); }
  }
  async function decorate(owner, result, options = {}, requestSource = result?.path) {
    if (!result?.ok || !['html','page'].includes(result.kind) || !/\.html?$/i.test(result.path || '') || offlinePage(result.path)) return result;
    const project = getProjectRoot();
    const source = await fs.realpath(result.path);
    const projectPath = await fs.realpath(project);
    // External attached sites are rooted at their selected HTML directory.
    // In-project pages retain their project-relative layout (including ../).
    const relative = path.relative(projectPath, source).split(path.sep);
    const chatOutput = relative[0] === 'YAAM-data' && relative[1] === 'chats' && /^chat-/.test(relative[2] || '') && relative[3] === 'output';
    const root = chatOutput ? path.join(projectPath, ...relative.slice(0,4)) : within(projectPath, source) ? projectPath : path.dirname(source);
    if (!owners.has(owner)) {
      owners.add(owner); owner.once('destroyed', () => clear(owner));
      owner.on('render-process-gone', () => clear(owner));
      owner.on('did-start-navigation', (_event, _url, inPlace, main) => { if (main && !inPlace) clear(owner); });
    }
    if (!sessions.has(owner.session)) { owner.session.protocol.handle(SCHEME, handle); sessions.add(owner.session); }
    const id = randomUUID();
    const url = `${SCHEME}://${id}/${path.relative(root, source).split(path.sep).map(encodeURIComponent).join('/')}`;
    const ticket = {id, url, source, requestSource, root, project, owner, conversationId:options?.conversationId,
      attachment:options?.attachment === true, document:null};
    ticket.expiry = setTimeout(() => release(owner, id), 30000); ticket.expiry.unref?.();
    tickets.set(id, ticket);
    return {...result, browserPreview:{id, url}};
  }
  function mount(owner, id, document) {
    const ticket = tickets.get(id);
    if (!ticket || ticket.owner !== owner || !current(ticket) || typeof document !== 'string' || Buffer.byteLength(document) > 8 * 1024 * 1024) return {ok:false};
    clearTimeout(ticket.expiry); ticket.document = document;
    return {ok:true, url:ticket.url};
  }
  return {decorate, mount, release, clear, valid, handle};
}
module.exports = {SCHEME, PRIVILEGES, POLICY, createHtmlPreviewProtocol};
