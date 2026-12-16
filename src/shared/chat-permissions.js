(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ChatPermissions = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // Native CLI values are kept separate from labels and legacy YAAM ask/auto.
  // The Python resolver is checked against this catalog by the contract tests.
  const option = (value, label, description) => Object.freeze({ value, label, description });
  const nativeModes = first => [
    option(first, "Ask for approval", "The CLI asks before actions that require approval."),
    option("acceptEdits", "Accept edits", "Automatically accept file edits; other actions follow the CLI permission rules."),
    option("plan", "Plan", "Explore and prepare a plan before making changes."),
    option("auto", "Auto review", "The provider's classifier reviews actions. This is not unrestricted access."),
    option("dontAsk", "Do not ask", "Deny actions that require approval unless already allowed by CLI rules."),
    option("bypassPermissions", "Bypass permissions", "Use the CLI bypass mode. Managed restrictions and any remaining native prompts still apply."),
  ];
  const catalogs = {
    openai: {
      defaultMode: "on-request", defaultSandbox: "read-only", defaultReviewer: "user",
      modes: [
        option("on-request", "On request", "Codex requests approval when it needs additional permissions."),
        option("never", "Never ask", "Codex cannot request approval; actions stay within the selected sandbox."),
      ],
      sandboxes: [
        option("read-only", "Read only", "Commands cannot write files inside the sandbox."),
        option("workspace-write", "Workspace write", "Allow writes in the workspace and CLI-approved temporary directories."),
        option("danger-full-access", "Full access", "Run commands without filesystem sandbox restrictions."),
      ],
      reviewers: [
        option("user", "You", "Approval requests are shown in this chat."),
        option("auto_review", "Codex auto review", "Codex reviews approval requests using its native automatic reviewer."),
      ],
    },
    qwen: {
      defaultMode: "default", sandboxes: [], reviewers: [],
      modes: [
        option("default", "Ask for approval", "The CLI asks before actions that require approval."),
        option("plan", "Plan", "Explore and prepare a plan before making changes."),
        option("auto-edit", "Accept edits", "Automatically accept file edits; other actions follow the CLI permission rules."),
        option("auto", "Auto review", "The provider's classifier reviews actions. This is not unrestricted access."),
        option("yolo", "Bypass permissions", "Use the CLI bypass mode. Managed restrictions and any remaining native prompts still apply."),
      ],
    },
    antigravity: {
      defaultMode: "request-review", defaultSandbox: "off", defaultExecution: "default", reviewers: [],
      modes: [
        option("request-review", "Request review", "Ask before actions that require review under the selected execution mode."),
        option("proceed-in-sandbox", "Proceed in sandbox", "Run sandboxed commands without review and ask before commands outside the sandbox."),
        option("always-proceed", "Always proceed", "Allow provider tools without interactive review. Conversation isolation still applies."),
        option("strict", "Strict", "Apply the provider's strict tool permission policy."),
      ],
      executions: [
        option("default", "Default", "Review workspace edits and apply the selected tool permission policy."),
        option("accept-edits", "Accept edits", "Automatically accept workspace edits and apply the selected policy to commands."),
        option("auto", "Auto review", "Automatically review commands and accept workspace edits where the CLI supports Auto. Strict and Always proceed take precedence."),
        option("plan", "Plan", "Explore and prepare a plan before making changes."),
      ],
      sandboxes: [
        option("off", "Off", "Use the execution mode's normal terminal behavior. Auto enables its own sandbox."),
        option("on", "Terminal sandbox", "Enable the native terminal sandbox for commands."),
      ],
    },
    claude: {
      defaultMode: "manual", modes: nativeModes("manual"), sandboxes: [], defaultReviewer: "host",
      reviewers: [
        option("host", "You", "Approval requests are shown in this chat."),
        option("none", "Do not ask", "Claude denies actions that would require a permission prompt."),
      ],
    },
    grok: {
      defaultMode: "default", defaultSandbox: "configured", modes: nativeModes("default"), reviewers: [],
      sandboxes: [
        option("configured", "CLI configuration", "Use the sandbox profile configured in the CLI."),
        option("off", "Off", "Run commands without filesystem sandbox restrictions."),
        option("workspace", "Workspace", "Allow writes in the workspace, Grok state and temporary directories."),
        option("devbox", "Devbox", "Use Grok's development environment sandbox profile."),
        option("read-only", "Read only", "Use Grok's read-only profile; Grok state and temporary directories remain writable."),
        option("strict", "Strict", "Limit filesystem access to the workspace and system paths using Grok's strict profile."),
      ],
    },
  };
  for (const value of Object.values(catalogs)) {
    value.executions ??= [];
    [value.modes, value.sandboxes, value.reviewers, value.executions].forEach(Object.freeze);
    Object.freeze(value);
  }
  Object.freeze(catalogs);
  const catalog = provider => Object.hasOwn(catalogs, provider) ? catalogs[provider] : null;
  const contains = (items, value) => items.some(item => item.value === value);

  // These short values are already stored in chat history, queues and child snapshots.
  const agyProfiles = {
    "request-review": ["request-review", "off", "default"],
    "proceed-in-sandbox": ["proceed-in-sandbox", "on", "default"],
    "always-proceed": ["always-proceed", "off", "default"],
    strict: ["strict", "off", "default"],
    plan: ["strict", "off", "plan"],
  };
  function encode(provider, selection = {}) {
    const spec = catalog(provider);
    if (!spec) throw new Error("Unknown permission provider");
    const mode = selection.mode ?? spec.defaultMode;
    const sandbox = selection.sandbox ?? spec.defaultSandbox;
    const reviewer = selection.reviewer ?? spec.defaultReviewer;
    const execution = selection.execution ?? spec.defaultExecution;
    if ((spec.executions.length && !contains(spec.executions, execution)) || !contains(spec.modes, mode) || (spec.sandboxes.length && !contains(spec.sandboxes, sandbox))
        || (spec.reviewers.length && !contains(spec.reviewers, reviewer))) throw new Error("Unknown permission mode");
    if (provider === "antigravity") {
      const short = Object.keys(agyProfiles).find(key => {
        const [policy, terminal, agent] = agyProfiles[key];
        return policy === mode && terminal === sandbox && agent === execution;
      });
      return short ? provider + ":" + short : [provider, mode, sandbox, execution].join(":");
    }
    if (provider === "claude" && reviewer === "host") return provider + ":" + mode;
    return [provider, mode, ...(spec.sandboxes.length ? [sandbox] : []), ...(spec.reviewers.length ? [reviewer] : [])].join(":");
  }
  function decode(provider, value) {
    const spec = catalog(provider);
    if (!spec) throw new Error("Unknown permission provider");
    if (value === undefined || value === null || value === "ask") value = encode(provider);
    if (value === "auto") value = provider === "openai" ? "openai:never:danger-full-access:user"
      : provider === "grok" ? "grok:bypassPermissions:off"
      : provider === "qwen" ? "qwen:yolo" : provider === "antigravity" ? "antigravity:always-proceed" : "claude:bypassPermissions";
    if (typeof value !== "string") throw new Error("Unknown permission mode");
    const parts = value.split(":");
    if (provider === "antigravity" && parts.length === 2 && Object.hasOwn(agyProfiles, parts[1])) {
      parts.splice(1, 1, ...agyProfiles[parts[1]]);
    }
    if (provider === "claude" && parts.length === 2) parts.push("host");
    if (parts[0] !== provider || parts.length !== 2 + [spec.sandboxes, spec.reviewers, spec.executions].filter(items => items.length).length) {
      throw new Error("Unknown permission mode");
    }
    const selection = { mode: parts[1], ...(spec.sandboxes.length ? { sandbox: parts[2] } : {}),
      ...(spec.reviewers.length ? { reviewer: parts.at(-1) } : {}), ...(spec.executions.length ? { execution: parts.at(-1) } : {}) };
    if (encode(provider, selection) !== value) throw new Error("Unknown permission mode");
    return { ...selection, value };
  }
  function isValid(provider, value) {
    if (value === "ask" || value === "auto") return true;
    try { return typeof value === "string" && decode(provider, value).value === value; } catch { return false; }
  }
  function normalize(provider, value) {
    if (!catalog(provider)) return "ask";
    try { return decode(provider, value).value; } catch { return encode(provider); }
  }
  return Object.freeze({ catalog, encode, decode, isValid, normalize });
});
