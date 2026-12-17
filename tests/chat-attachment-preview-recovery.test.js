const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const sharp = require("sharp");
const { createChatImagePreviews } = require("../src/main/chat-image-preview");
const { authorizePreview } = require("../src/main/content-renderer");
const { chatsDir, chatFile } = require("../src/shared/project-layout");

const missing = "File not found. It may have been deleted, renamed or moved.";
const pixel = sharp({ create: { width: 1, height: 1, channels: 3, background: "green" } }).png().toBuffer();

async function fixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "YAAM-attachment-recovery-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "project"), originals = path.join(directory, "originals");
  await fs.mkdir(originals);
  const files = { image: path.join(originals, "image.png"), text: path.join(originals, "notes.txt"),
    pdf: path.join(originals, "report.pdf"), svg: path.join(originals, "drawing.svg"), media: path.join(originals, "audio.mp3") };
  await fs.writeFile(files.image, await pixel);
  await fs.writeFile(files.text, "Saved attachment\n".repeat(6000));
  await fs.writeFile(files.pdf, "%PDF-1.7\n1 0 obj<<>>endobj\ntrailer\n%%EOF\n");
  await fs.writeFile(files.svg, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
  await fs.writeFile(files.media, "ID3fixture audio");
  const chat = { id: "chat-saved-attachments", messages: [{ role: "user", content: "My attachments", attachments:
    Object.values(files).map(source => ({ path: source, name: path.basename(source) })) }] };
  const chatPath = chatFile(chatsDir(root), chat.id);
  await fs.mkdir(path.dirname(chatPath), { recursive: true });
  const save = () => fs.writeFile(chatPath, JSON.stringify(chat));
  await save();
  const other = chatFile(chatsDir(root), "chat-unrelated");
  await fs.mkdir(path.dirname(other), { recursive: true });
  await fs.writeFile(other, JSON.stringify({ id: "chat-unrelated", messages: [] }));
  const authorizeFile = (_owner, source, options) => authorizePreview({ root, source, conversationId: options.conversationId });
  const previews = createChatImagePreviews({ authorizeFile, decoder: async () => pixel });
  return { root, files, chat, save, authorizeFile, previews, options: { conversationId: chat.id } };
}

test("saved image and document attachments recover in a fresh window and after navigation without picker grants", async t => {
  const f = await fixture(t), owner = new EventEmitter();
  for (const phase of ["fresh", "navigation", "new-window"]) {
    if (phase === "navigation") owner.emit("did-start-navigation", {}, "file:///project.html", false, true);
    const window = phase === "new-window" ? {} : owner;
    assert.equal((await f.previews.preview(window, f.files.image, f.options)).ok, true, phase);
    for (const kind of ["text", "pdf", "svg", "media"]) {
      const result = await f.previews.previewDocument(window, f.files[kind], f.options);
      assert.equal(result.ok, true, `${phase}: ${kind}`);
      assert.equal(result.kind, kind === "text" ? "text-page" : kind);
      if (kind === "text") {
        const next = await f.previews.previewDocument(window, f.files.text, { ...f.options,
          offset: result.textPage.nextOffset, version: result.textPage.version });
        assert.equal(next.ok, true); assert.equal(next.textPage.offset, result.textPage.nextOffset);
      }
    }
  }
});

test("recovery never grants the path to another chat or a request with no conversation", async t => {
  const f = await fixture(t), owner = {};
  assert.equal((await f.previews.preview(owner, f.files.image, f.options)).ok, true);
  assert.equal((await f.previews.previewDocument(owner, f.files.text, f.options)).ok, true);
  for (const options of [{ conversationId: "chat-unrelated" }, {}]) {
    assert.equal((await f.previews.preview(owner, f.files.image, options)).ok, false);
    assert.equal((await f.previews.previewDocument(owner, f.files.text, options)).ok, false);
  }
  f.chat.messages = []; await f.save();
  assert.equal((await f.previews.preview(owner, f.files.image, f.options)).ok, false, "cached pixels do not outlive authorization");
  assert.equal((await f.previews.previewDocument(owner, f.files.text, f.options)).ok, false);
});

test("a missing saved image gives a specific error and recovers when its original file returns", async t => {
  const f = await fixture(t), owner = {};
  await fs.unlink(f.files.image);
  assert.equal((await f.previews.preview(owner, f.files.image, f.options)).errorKey, missing);
  await fs.writeFile(f.files.image, await pixel);
  assert.equal((await f.previews.preview(owner, f.files.image, f.options)).ok, true);
});

test("revoking durable authorization while decoding cannot publish the stale thumbnail", async t => {
  const f = await fixture(t);
  const previews = createChatImagePreviews({ authorizeFile: f.authorizeFile, decoder: async () => {
    f.chat.messages = []; await f.save(); return pixel;
  } });
  assert.equal((await previews.preview({}, f.files.image, f.options)).ok, false);
});

test("navigation while scope recovery is pending cannot authorize the replacement page", async t => {
  const f = await fixture(t), owner = new EventEmitter();
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const previews = createChatImagePreviews({ decoder: () => assert.fail("Expired page must not decode"),
    authorizeFile: async () => { started(); return new Promise(resolve => { release = resolve; }); } });
  const pending = previews.preview(owner, f.files.image, f.options);
  await waiting; owner.emit("did-start-navigation", {}, "file:///replacement.html", false, true);
  release({ ok: true, path: await fs.realpath(f.files.image) });
  assert.equal((await pending).ok, false);
});

test("newly chosen unsaved attachments retain immediate native previews", async t => {
  const f = await fixture(t), owner = {};
  const previews = createChatImagePreviews({ decoder: async () => pixel,
    authorizeFile: () => assert.fail("Picker-selected draft needs no saved chat") });
  previews.allowFiles(owner, [f.files.image, f.files.text]);
  assert.equal((await previews.preview(owner, f.files.image, { conversationId: "new-unsaved-chat" })).ok, true);
  assert.equal((await previews.previewDocument(owner, f.files.text, { conversationId: "new-unsaved-chat" })).ok, true);
});
