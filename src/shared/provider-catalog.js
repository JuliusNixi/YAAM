(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMProviders = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // Identity only. Authentication, models and capabilities come from the CLI.
  const entries = Object.freeze([
    { id: "openai", label: "OpenAI", icon: "openai.png" },
    { id: "claude", label: "Claude", icon: "claude-ai.png" },
    { id: "grok", label: "Grok", icon: "grok.png", monochrome: true },
    { id: "antigravity", label: "Google Antigravity", icon: "antigravity.png" },
    { id: "qwen", label: "Qwen", icon: "qwen.svg", monochrome: true },
  ].map(Object.freeze));
  const ids = Object.freeze(entries.map(item => item.id));
  const labels = Object.freeze(Object.fromEntries(entries.map(item => [item.id, item.label])));
  const icons = Object.freeze(Object.fromEntries(entries.map(item => [item.id, item.icon])));
  const get = id => entries.find(item => item.id === id);
  const has = id => ids.includes(id);
  const connected = statuses => ids.filter(id => statuses?.[id] === "connected");
  return Object.freeze({ entries, ids, labels, icons, get, has, connected });
});
