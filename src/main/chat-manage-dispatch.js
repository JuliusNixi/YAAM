const service = require("./engine-service");

let handler = async () => ({ ok: false, error: "Chat management is unavailable." });

function setManageChatHandler(fn) {
  handler = typeof fn === "function" ? fn : handler;
}

function performManageChat(action, fields, runnerRoot) {
  return handler(action, fields, runnerRoot);
}

async function writeManageResult(child, manageId, result, action) {
  if (!child?.stdin || child.stdin.destroyed || child.stdin.writable === false) return;
  let visible;
  try {
    // RDP and terminal pages have their own bounded, chat-scoped wire schemas.
    // Binary images and terminal escapes must not enter metadata processing.
    visible = action === "__rdp_client" || action === "__chat_terminal" ? result
      : result && typeof result === "object" && await service.call("chat.publicResult", {value: result, includeChange: true});
  } catch { /* An unavailable engine cannot authorize a result. */ }
  if (!child.stdin || child.stdin.destroyed || child.stdin.writable === false) return;
  const body = JSON.stringify({
    type: "manage_chat_response",
    manageId,
    result: visible || { ok: false, error: "Could not update the chat." },
  });
  child.stdin.write(body + "\n", error => { if (error && error.code !== "EPIPE") { /* the turn owns the failure */ } });
}

function replyManageChat(child, event, runnerRoot) {
  if (!event || event.type !== "manage_chat" || typeof event.manageId !== "string" || !/^[a-f0-9]{32}$/.test(event.manageId)) return false;
  const manageId = event.manageId;
  const action = typeof event.action === "string" ? event.action : "";
  const fields = event.fields && typeof event.fields === "object" && !Array.isArray(event.fields) ? event.fields : {};
  Promise.resolve()
    .then(() => performManageChat(action, fields, runnerRoot))
    .then(result => writeManageResult(child, manageId, result, action))
    .catch(() => writeManageResult(child, manageId, { ok: false, error: "Could not update the chat." }, action));
  return true;
}

module.exports = { setManageChatHandler, performManageChat, replyManageChat };
