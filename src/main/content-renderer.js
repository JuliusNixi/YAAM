// Transport only. Parsing/rendering belongs to engine.rendering (also used by Print).
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const { ENGINE_CWD } = require('./paths');
const { cliEnv } = require('../shared/connectors');
const { resolvePythonAsync } = require('./engine');
const FAILURE = {ok:false, errorKey:'Could not load the preview.'};
const MAX_BYTES = 64 * 1024 * 1024;
// engine.rendering is a stateless JSON-lines process: the same payload always
// produces the same result. That makes rendered output safe to cache and safe
// to spread over a pool of identical workers. Only the pure formatting ops are
// cached; artifact/authorize_preview/document touch the filesystem and are not.
const POOL_SIZE = Math.max(2, Math.min(4, (os.cpus?.() || []).length || 2));
const CACHEABLE = new Set(['markdown','output','code','svg','literal','links','transcript','answer','normalize_subagents','subagent_activity']);
let contextWorker = null, contextChain = Promise.resolve();
let generation = 0;

function environment() {
  return {...cliEnv({ engineRoot: ENGINE_CWD }), PYTHONUNBUFFERED:'1', PYTHONIOENCODING:'utf-8',
    PYTHONPATH:ENGINE_CWD, YAAM_RENDER_NODE:process.execPath};
}
function childOptions() { return {cwd:ENGINE_CWD, env:environment(), windowsHide:true, stdio:['pipe','pipe','pipe']}; }

// --- Rendered-output cache (memory LRU + on-disk, in the project) ------------
const MEM_MAX_BYTES = 96 * 1024 * 1024, MEM_MAX_ENTRIES = 5000;
const DISK_MAX_BYTES = 800 * 1024 * 1024, DISK_MAX_ENTRIES = 40000, DISK_MAX_ENTRY_BYTES = 24 * 1024 * 1024;
const memory = new Map();
let memoryBytes = 0;
let cacheDir = null, diskReady = null, fingerprint = null, writes = 0;
const pendingCacheWrites = new Set();

function trackCacheWrite(work) {
  pendingCacheWrites.add(work);
  work.then(() => pendingCacheWrites.delete(work), () => pendingCacheWrites.delete(work));
  return work;
}

function renderingFingerprint() {
  if (fingerprint) return fingerprint;
  // Any change to the rendering code must invalidate previously cached HTML.
  const dir = path.join(ENGINE_CWD, 'engine', 'rendering');
  const hash = crypto.createHash('sha1');
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === '.DS_Store') continue;
      const stat = fs.statSync(path.join(dir, name));
      if (stat.isFile()) hash.update(name + ':' + stat.size + ':' + Math.round(stat.mtimeMs) + '\n');
    }
  } catch { hash.update('unknown'); }
  // The canonical transcript parser lives outside engine/rendering. Its
  // repairs must also invalidate saved HTML and extracted-answer caches.
  try {
    const stat = fs.statSync(path.join(ENGINE_CWD, 'engine', 'transcript.py'));
    hash.update('transcript.py:' + stat.size + ':' + Math.round(stat.mtimeMs) + '\n');
  } catch { hash.update('transcript:unknown'); }
  return (fingerprint = hash.digest('hex').slice(0, 16));
}

function cacheKey(serialized) {
  return crypto.createHash('sha256').update(renderingFingerprint()).update('\0').update(serialized).digest('hex');
}

function memoryGet(key) {
  const entry = memory.get(key);
  if (!entry) return undefined;
  memory.delete(key); memory.set(key, entry); // LRU touch
  return entry.result;
}
function memorySet(key, result, bytes) {
  const existing = memory.get(key);
  if (existing) { memoryBytes -= existing.bytes; memory.delete(key); }
  memory.set(key, {result, bytes}); memoryBytes += bytes;
  while (memory.size > MEM_MAX_ENTRIES || memoryBytes > MEM_MAX_BYTES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memoryBytes -= memory.get(oldest).bytes; memory.delete(oldest);
  }
}

function diskPathFor(directory, key) { return path.join(directory, key.slice(0, 2), key); }

async function diskGet(directory, key) {
  const target = diskPathFor(directory, key);
  try {
    const text = await fsp.readFile(target, 'utf8');
    const result = JSON.parse(text);
    fsp.utimes(target, new Date(), new Date()).catch(() => {}); // LRU by mtime
    return result;
  } catch { return undefined; }
}

async function diskSet(directory, key, serializedResult) {
  if (serializedResult.length > DISK_MAX_ENTRY_BYTES) return;
  const target = diskPathFor(directory, key);
  try {
    await fsp.mkdir(path.dirname(target), {recursive:true});
    const tmp = target + '.' + process.pid + '.' + (writes++).toString(36) + '.tmp';
    await fsp.writeFile(tmp, serializedResult, 'utf8');
    await fsp.rename(tmp, target);
    if ((writes & 511) === 0) await pruneDisk(directory);
  } catch { /* best effort */ }
}

async function pruneDisk(directory) {
  const files = [];
  try {
    for (const bucket of await fsp.readdir(directory)) {
      if (bucket.length !== 2) continue;
      const dir = path.join(directory, bucket);
      for (const name of await fsp.readdir(dir).catch(() => [])) {
        if (name === '.DS_Store') continue;
        const filename = path.join(dir, name);
        try {
          const stat = await fsp.stat(filename);
          if (name.endsWith('.tmp')) {
            // A second client can be publishing a cache entry in this bucket.
            if (Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) await fsp.rm(filename, {force:true});
          } else files.push({p:filename, mtime:stat.mtimeMs, size:stat.size});
        } catch { /* another client removed it */ }
      }
    }
  } catch { return; }
  let total = files.reduce((sum, f) => sum + f.size, 0);
  if (files.length <= DISK_MAX_ENTRIES && total <= DISK_MAX_BYTES) return;
  files.sort((a, b) => a.mtime - b.mtime); // oldest first
  let remaining = files.length;
  for (const file of files) {
    if (remaining <= DISK_MAX_ENTRIES && total <= DISK_MAX_BYTES) break;
    await fsp.rm(file.p, {force:true}).catch(() => {});
    total -= file.size; remaining--;
  }
}

// The project owns its render cache so it moves and is cleaned with the project.
function configureRenderCache(dir) {
  const next = dir ? path.join(dir, 'YAAM-data', '.render-cache') : null;
  if (next === cacheDir) return;
  cacheDir = next;
  if (!cacheDir) return;
  diskReady = trackCacheWrite(fsp.mkdir(next, {recursive:true}).then(() => pruneDisk(next)).catch(() => {}));
}

// --- Worker pool for the default (non-context) rendering path ----------------
const pool = []; // { child }
const idle = [];
const waiters = [];
function makeSlot() {
  const slot = {child:null};
  pool.push(slot);
  return slot;
}
function acquireSlot() {
  if (idle.length) return Promise.resolve(idle.pop());
  if (pool.length < POOL_SIZE) return Promise.resolve(makeSlot());
  return new Promise(resolve => waiters.push(resolve));
}
function releaseSlot(slot) {
  if (!pool.includes(slot)) return;
  const waiter = waiters.shift();
  if (waiter) waiter(slot); else idle.push(slot);
}

function runOnChild(getChild, setChild, payload, expectedGeneration, timeoutMs) {
  return new Promise(resolve => { runOnChildImpl(getChild, setChild, payload, expectedGeneration, timeoutMs, resolve).catch(() => resolve(FAILURE)); });
}

async function runOnChildImpl(getChild, setChild, payload, expectedGeneration, timeoutMs, resolve) {
    if (expectedGeneration !== generation) return resolve(FAILURE);
    let child = getChild();
    if (!child || child.exitCode !== null || child.killed) {
      const launch = await require('./engine-service').streamLauncher('render', ['-m', 'engine.rendering'], resolvePythonAsync, spawn);
      if (!launch || expectedGeneration !== generation) return resolve(FAILURE);
      child = launch(childOptions());
      // A shared engine may disconnect between two render requests.
      child.on('error', () => {});
      child.stdout.setEncoding('utf8');
      child.stderr.on('data', () => {});
      child.stdin.on('error', () => {});
      setChild(child);
    }
    let buffer = '', settled = false;
    const finish = result => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      child.stdout.off('data', data); child.off('close', failed); child.off('error', failed);
      if (!result?.ok) { setChild(null); child.stdin.end(); child.kill(); }
      resolve(result);
    };
    const failed = () => finish(FAILURE);
    const data = text => {
      buffer += text;
      if (buffer.length > MAX_BYTES) return failed();
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try { finish(JSON.parse(buffer.slice(0, newline))); } catch { failed(); }
    };
    const timer = setTimeout(failed, timeoutMs);
    child.stdout.on('data', data); child.once('close', failed); child.once('error', failed);
    try { child.stdin.write((typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n'); } catch { failed(); }
}

async function poolRun(serialized, expectedGeneration) {
  const slot = await acquireSlot();
  if (!slot) return FAILURE;
  try {
    return await runOnChild(() => slot.child, child => { slot.child = child; }, serialized, expectedGeneration, 15000);
  } finally {
    releaseSlot(slot);
  }
}

function isolatedRun(payload, expectedGeneration) {
  const holder = {child:null};
  return runOnChild(() => holder.child, child => { holder.child = child; }, payload, expectedGeneration, 30000)
    .finally(() => { if (holder.child) { holder.child.stdin.end(); holder.child.kill(); } });
}

function stopContentRenderer() {
  ++generation;
  const children = pool.map(slot => slot.child).concat(contextWorker);
  pool.length = 0; idle.length = 0; contextWorker = null;
  for (const resume of waiters.splice(0)) resume(null);
  for (const child of children) if (child) { child.stdin.end(); child.kill(); }
  return Promise.all([...pendingCacheWrites]);
}

async function cachedRender(serialized, expectedGeneration) {
  const key = cacheKey(serialized);
  const hit = memoryGet(key);
  if (hit !== undefined) return hit;
  const directory = cacheDir;
  if (directory) {
    if (diskReady) { try { await diskReady; } catch { /* ignore */ } }
    const stored = await diskGet(directory, key);
    if (stored !== undefined) { memorySet(key, stored, serialized.length); return stored; }
  }
  const result = await poolRun(serialized, expectedGeneration);
  if (result?.ok && expectedGeneration === generation) {
    let serializedResult;
    try { serializedResult = JSON.stringify(result); } catch { serializedResult = null; }
    if (serializedResult) {
      memorySet(key, result, serializedResult.length);
      if (directory && directory === cacheDir) {
        trackCacheWrite(diskSet(directory, key, serializedResult));
      }
    }
  }
  return result;
}

function renderContent(payload) {
  if (payload?.op === "purgeSubagents") return require("./engine-service").call("native.purge", payload.params);
  if (payload?.op === "queueCommand" && ["transition", "followup", "clock"].includes(payload.operation)) {
    return require("./engine-service").call("queue." + payload.operation, payload.params).then(value => ({value}), error => ({error: error.message}));
  }
  const expectedGeneration = generation;
  // ephemeral: a transient state (the live render of a streaming answer). It
  // is rendered by the pool but never stored: every chunk would otherwise add
  // a megabyte-sized entry to the memory and disk caches.
  let ephemeral = false;
  if (payload && typeof payload === 'object' && 'ephemeral' in payload) {
    ephemeral = payload.ephemeral === true;
    payload = {...payload};
    delete payload.ephemeral;
  }
  let serialized;
  try { serialized = JSON.stringify(payload); } catch { return Promise.resolve(FAILURE); }
  if (payload?.op === 'chat_context') {
    if (!Array.isArray(payload.messages) || serialized.length > 48 * 1024 * 1024) return Promise.resolve(FAILURE);
    // Context recovery must never hold the queue used by visible previews and
    // legacy synchronous rendering. Keep a separate persistent worker.
    const result = contextChain.then(() => runOnChild(() => contextWorker, child => { contextWorker = child; }, serialized, expectedGeneration, 15000),
      () => runOnChild(() => contextWorker, child => { contextWorker = child; }, serialized, expectedGeneration, 15000));
    contextChain = result.then(() => {}, () => {});
    return result;
  }
  if (!payload || typeof payload !== 'object' || !['markdown','output','code','svg','literal','links','fallback','transcript','answer','normalize_subagents','subagent_activity'].includes(payload.op) || serialized.length > 16 * 1024 * 1024) return Promise.resolve(FAILURE);
  if (CACHEABLE.has(payload.op) && !ephemeral) return cachedRender(serialized, expectedGeneration);
  return poolRun(serialized, expectedGeneration);
}

let artifactActive = 0;
const artifactQueue = [];
function drainArtifacts() {
  while (artifactActive < 2 && artifactQueue.length) {
    const {payload, resolve, expectedGeneration} = artifactQueue.shift(); artifactActive++;
    isolatedRun(payload, expectedGeneration).then(resolve, () => resolve(FAILURE)).finally(() => { artifactActive--; drainArtifacts(); });
  }
}
function renderArtifact(payload) {
  return new Promise(resolve => { artifactQueue.push({payload:{...payload, op:'artifact'}, resolve, expectedGeneration:generation}); drainArtifacts(); });
}
function authorizePreview(payload) {
  return new Promise(resolve => { artifactQueue.push({payload:{...payload, op:'authorize_preview'}, resolve, expectedGeneration:generation}); drainArtifacts(); });
}
function renderDocument(payload) { return isolatedRun({op:'document', extension:payload.extension, bytes:Buffer.from(payload.bytes).toString('base64')}, generation); }
async function renderMedia(extension, bytes) {
  const mime = require('../shared/chat-attachment-kinds').MEDIA[extension];
  if (['mp3', 'ogg', 'flac'].includes(extension)) return {kind:'media', mime, bytes};
  const result = await isolatedRun({op:'media_preview', extension, bytes:bytes.toString('base64')}, generation);
  if (!result.ok) return {kind:'limited', noticeKey:'This media could not be decoded. Open or save the original file.'};
  if (result.kind === 'limited') return result;
  return {kind:'media', mime:result.mime, playbackErrorKey:result.playbackErrorKey, bytes:result.bytes ? Buffer.from(result.bytes, 'base64') : bytes};
}

// Headless callers/tests can use the identical Python API without Electron IPC.
function renderContentSync(payload) {
  try { return require('./engine-service').repeatedSync('render.content', {payload}); }
  catch { return FAILURE; }
}
module.exports = {renderContent, renderContentSync, renderArtifact, authorizePreview, renderDocument, renderMedia, stopContentRenderer, configureRenderCache};
