(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatSchedule = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
  const pad = value => String(value).padStart(2, "0");

  function toLocalValue(value, { seconds = false } = {}) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return seconds ? `${local}:${pad(date.getSeconds())}` : local;
  }

  function fromLocalValue(value) {
    const match = LOCAL.exec(String(value || ""));
    if (!match) return null;
    const year = Number(match[1]), month = Number(match[2]) - 1, day = Number(match[3]);
    const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6] || 0);
    if (month < 0 || month > 11 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
    const date = new Date(year, month, day, hour, minute, second, 0);
    if (Number.isNaN(date.getTime()) || date.getFullYear() !== year || date.getMonth() !== month
      || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) return null;
    return date;
  }

  function toIso(value) {
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  }

  function isFuture(value, { now = () => Date.now() } = {}) {
    const date = value instanceof Date ? value : new Date(value);
    const time = date.getTime();
    return !Number.isNaN(time) && time > now();
  }

  function minLocalValue({ now = () => Date.now(), seconds = false } = {}) {
    const current = now();
    if (!Number.isFinite(current)) return "";
    const step = seconds ? 1000 : 60_000;
    const next = Math.floor(current / step) * step + step;
    return toLocalValue(new Date(next), { seconds });
  }

  function createClock(options = {}) {
    const {now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, maxDelay = 60_000} = options;
    const native = !Object.keys(options).length && globalThis.window?.YAAM?.scheduleDeadline;
    const handles = new Map();
    const command = typeof module === "object" && module.exports ? require("./chat-queue").command : window.YAAMChatQueue.command;
    const deadline = at => command("clock", {at, now: now(), maxDelay});
    function disarm(id) {
      const handle = handles.get(id);
      if (handle !== undefined) { if (native) handle(); else clearTimer(handle); }
      handles.delete(id);
    }
    function arm(id, sendAt, fire) {
      disarm(id);
      const at = new Date(sendAt).getTime();
      if (Number.isNaN(at) || typeof fire !== "function") return;
      if (native) {
        handles.set(id, native(at, () => { handles.delete(id); fire(id); }));
        return;
      }
      const plan = deadline(at);
      if (!plan.valid) return;
      handles.set(id, setTimer(() => {
        handles.delete(id);
        if (deadline(at).due) fire(id);
        else arm(id, sendAt, fire);
      }, plan.delay));
    }
    function clear() {
      for (const id of [...handles.keys()]) disarm(id);
    }
    return { arm, disarm, clear, get size() { return handles.size; } };
  }

  return { toLocalValue, fromLocalValue, toIso, isFuture, minLocalValue, createClock };
});
