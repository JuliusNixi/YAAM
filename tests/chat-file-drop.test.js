const test = require("node:test");
const assert = require("node:assert/strict");
const drop = require("../src/renderer/js/chat-file-drop.js");

test("OS file drags are accepted and in-app chat pane drags are ignored", () => {
  assert.equal(drop.isOsFileDrag({ dataTransfer: { types: ["Files"] } }), true);
  assert.equal(drop.isOsFileDrag({ dataTransfer: { types: ["Files", "text/uri-list"] } }), true);
  assert.equal(drop.isOsFileDrag({
    dataTransfer: { types: ["Files", "application/x-yaam-chat"] },
  }), false);
  assert.equal(drop.isOsFileDrag({ dataTransfer: { types: ["text/plain"] } }), false);
  assert.equal(drop.isOsFileDrag({ dataTransfer: { types: [] } }), false);
  assert.equal(drop.isOsFileDrag({}), false);
  const types = { contains: type => type === "Files" };
  assert.equal(drop.isOsFileDrag({ dataTransfer: { types } }), true);
});
