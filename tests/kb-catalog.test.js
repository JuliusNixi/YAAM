const test = require("node:test");
const assert = require("node:assert/strict");
const { BUILTIN_MCPS, SYSTEM_MCPS, mcpFolder } = require("../src/shared/kb");

test("the MCP catalog distinguishes automatic chat tools without changing runtime names", () => {
  const folder = mcpFolder();
  assert.equal(folder.kind, "folder");
  assert.equal(folder.name, "MCP");
  assert.equal(BUILTIN_MCPS.length, 12);
  assert.deepEqual(folder.children.slice(0, BUILTIN_MCPS.length), BUILTIN_MCPS);
  assert.deepEqual(SYSTEM_MCPS.map(({ server, name, label, system }) => ({ server, name, label, system })), [
    { server: "YAAM_chat_terminal_sys", name: "create_terminal", label: "YAAM_chat_terminal_sys", system: true },
    { server: "YAAM_references_sys", name: "cite_sources", label: "YAAM_references_sys", system: true },
    { server: "YAAM_post_message_editing_sys", name: "update_message", label: "YAAM_post_message_editing_sys", system: true },
    { server: "YAAM_notifications_sys", name: "send_notification", label: "YAAM_notifications_sys", system: true },
    { server: "YAAM_chat_title_summary_sys", name: "set_chat_title", label: "YAAM_chat_title_ summary_sys", system: true },
    { server: "YAAM_conversation_isolation_sys", name: "get_conversation_scope", label: "YAAM_conversation_isolation_sys", system: true },
    { server: "YAAM_subagent_name_sys", name: "report_subagent_name", label: "YAAM_subagent_name_sys", system: true },
    { server: "YAAM_task_chat_sys", name: "create_task", label: "YAAM_task_chat_sys", system: true },
    { server: "YAAM_manage_chat_sys", name: "create_chat", label: "YAAM_manage_chat_sys", system: true },
    { server: "YAAM_send_chat_message_sys", name: "send_chat_message", label: "YAAM_send_chat_message_sys", system: true },
    { server: "YAAM_html_chat_render_sys", name: "show_html", label: "YAAM_html_chat_render_sys", system: true },
    { server: "YAAM_file_preview_chat_sys", name: "show_file", label: "YAAM_file_preview_chat_sys", system: true },
  ]);
  assert.deepEqual(folder.children.slice(BUILTIN_MCPS.length), SYSTEM_MCPS);
  assert.equal(new Set(folder.children.map(item => `${item.server}:${item.name}`)).size, folder.children.length);
  assert.equal(folder.children.find(item => item.name === "YAAM_ask_user").system, undefined);
  const rdp = BUILTIN_MCPS.find(item => item.name === "YAAM_RDP_client");
  assert.equal(rdp.server, rdp.name);
  assert.equal(rdp.system, undefined);
  assert.ok(rdp.chatOnly);
  assert.deepEqual(folder.children.find(item => item.name === "YAAM_print"), { kind: "mcp", name: "YAAM_print", server: "YAAM" });
  for (const item of SYSTEM_MCPS) {
    assert.ok(item.server.endsWith("_sys"));
    assert.equal(item.kind, "mcp");
    assert.equal(typeof item.description, "string");
    assert.ok(item.description.trim());
  }
  assert.match(SYSTEM_MCPS.find(item => item.name === "send_chat_message").description, /directly created or delegated history chat/);
  assert.match(SYSTEM_MCPS.find(item => item.name === "create_task").description, /task list.*message box/);
  assert.match(SYSTEM_MCPS.find(item => item.name === "create_chat").description, /Mandatory Python system MCP/);
  assert.match(SYSTEM_MCPS.find(item => item.name === "create_chat").description, /read and send messages in chats they create directly/);
  assert.match(SYSTEM_MCPS.find(item => item.name === "create_chat").description, /cannot be disabled/);
  for (const name of ["show_html", "show_file"]) {
    assert.match(SYSTEM_MCPS.find(item => item.name === name).description, /every chat/);
  }
  assert.match(SYSTEM_MCPS.find(item => item.name === "show_file").description, /does not open a Python study window/);
  const whiteboard = BUILTIN_MCPS.find(item => item.name === "YAAM_whiteboard");
  assert.equal(whiteboard.server, "YAAM_whiteboard");
  assert.equal(whiteboard.system, undefined);
  assert.equal(whiteboard.label, undefined);
  assert.match(whiteboard.description, /knowledge base/i);
  assert.equal(SYSTEM_MCPS.some(item => item.name === "YAAM_whiteboard"), false);
  const study = BUILTIN_MCPS.find(item => item.name === "YAAM_help_studying_docs");
  assert.equal(study.server, "YAAM_help_studying_docs");
  assert.equal(study.system, undefined);
  assert.equal(study.label, undefined);
  assert.match(study.description, /knowledge base/i);
  assert.equal(SYSTEM_MCPS.some(item => item.name === "YAAM_help_studying_docs"), false);
});

test("each MCP folder has independent children and leaves both source catalogs intact", () => {
  const builtins = structuredClone(BUILTIN_MCPS);
  const system = structuredClone(SYSTEM_MCPS);
  const first = mcpFolder();
  const second = mcpFolder();
  first.children[0].name = "changed";
  first.children[BUILTIN_MCPS.length].label = "changed_system";
  first.children[BUILTIN_MCPS.length].system = false;
  first.children.pop();
  assert.deepEqual(BUILTIN_MCPS, builtins);
  assert.deepEqual(SYSTEM_MCPS, system);
  assert.deepEqual(second, mcpFolder());
  assert.equal(second.children.length, BUILTIN_MCPS.length + SYSTEM_MCPS.length);
});
