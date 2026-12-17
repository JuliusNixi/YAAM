const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { extensionOf, kindFromName, languageFor, mediaType, playbackType, previewExtensions } = require("../src/shared/chat-attachment-kinds");

test("attachment kinds follow filename extensions for chat previews", () => {
  assert.equal(extensionOf("/tmp/Note.JSON"), "json");
  assert.equal(kindFromName("photo.JPEG"), "image");
  assert.equal(kindFromName("scan.heic"), "image");
  assert.equal(kindFromName("specimen.TTF"), "font");
  assert.equal(kindFromName("symbols.otf"), "font");
  assert.equal(kindFromName("notes.pdf"), "pdf");
  assert.equal(kindFromName("icon.svg"), "svg");
  assert.equal(kindFromName("letter.docx"), "office");
  assert.equal(kindFromName("book.xls"), "office");
  assert.equal(kindFromName("letter.rtf"), "office");
  assert.equal(kindFromName("page.odt"), "office");
  assert.equal(kindFromName("deck.pptx"), "office");
  assert.equal(kindFromName("deck.PPT"), "office");
  assert.equal(kindFromName("sheet.ods"), "");
  assert.equal(kindFromName("clip.mp4"), "media");
  assert.equal(kindFromName("song.mp3"), "media");
  assert.equal(kindFromName("code.py"), "text");
  assert.equal(kindFromName("readme.md"), "text");
  assert.equal(kindFromName("archive.zip"), "");
  assert.equal(languageFor("app.js"), "javascript");
  assert.equal(languageFor("Main.java"), "java");
  assert.equal(languageFor("notes.txt"), "");
  assert.equal(languageFor("data.yaml"), "yaml");
  assert.equal(kindFromName("voice.wav"), "media");
  assert.equal(kindFromName("clip.webm"), "media");
  assert.equal(kindFromName("page.html"), "html");
  assert.equal(kindFromName("flow.mmd"), "mermaid");
  assert.equal(mediaType("clip.MOV"), "video/quicktime");
  assert.equal(playbackType("clip.MOV"), "video/mp4");
  assert.equal(mediaType("track.mp3"), "audio/mpeg");
  assert.equal(playbackType("voice.wav"), "audio/wav");
  assert.equal(playbackType("clip.webm"), "video/webm");
});

test("previewable extensions cover chat and MCP show_file cards", () => {
  const { previewExtensions, previewable } = require("../src/shared/chat-attachment-kinds");
  const list = previewExtensions();
  for (const ext of ["png", "pdf", "svg", "docx", "xlsx", "rtf", "odt", "ppt", "pptx", "py", "js", "json", "css", "tsv", "mp3", "mp4", "mov", "wav", "ogg", "m4a", "flac", "webm", "html", "mmd"]) {
    assert.ok(list.includes(ext), ext);
    assert.equal(previewable(`file.${ext}`), true, ext);
  }
  assert.equal(previewable("slides.ppt"), true);
  assert.equal(previewable("sheet.ods"), false);
});

test("mermaid and html attachments use the same kinds as the LLM preview", () => {
  const { kindFromName, languageFor, previewExtensions, previewable } = require("../src/shared/chat-attachment-kinds");
  for (const name of ["flusso.mmd", "Flusso.MERMAID", "/tmp/out/flow.mermaid"]) {
    assert.equal(kindFromName(name), "mermaid", name);
    assert.equal(languageFor(name), "", name);
    assert.equal(previewable(name), true, name);
  }
  assert.equal(kindFromName("grafico.html"), "html");
  assert.equal(kindFromName("grafico.htm"), "html");
  for (const ext of ["mmd", "mermaid", "html", "htm"]) assert.ok(previewExtensions().includes(ext), ext);
});

test("the LLM preview fallback list contains every attachment preview extension", () => {
  const source = fs.readFileSync(path.join(__dirname, "../engine/rendering/markdown.js"), "utf8");
  const listed = source.match(/\|\| "([^"]+)"\.split\(" "\)/)[1].split(" ");
  for (const ext of previewExtensions()) assert.ok(listed.includes(ext), ext);
});
