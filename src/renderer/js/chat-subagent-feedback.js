/* Keep readable failure feedback separate from the original saved diagnostic. */
(() => {
  function describe(reason, t = value => value) {
    const raw = String(reason || "").trim();
    const clean = raw.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim();
    const uncertain = /^Last captured output \(failure cause not independently confirmed\):/i.test(clean);
    const interrupted = /Parent turn ended before this subagent reported completion/i.test(clean);
    // The engine's English form of a localized key (engine/native_mcp_routing.py).
    const unexecuted = /^(Calls?) not executed: (.+?)\. The model did not repeat (?:it|them) with the authentication YAAM requires\.$/.exec(clean);
    let summary = "";
    if (uncertain) summary = t("The execution failed; the last output does not confirm the cause.");
    else if (interrupted) summary = t("The parent turn ended before the subagent reported a result.");
    else if (unexecuted) {
      const key = unexecuted[1] === "Calls"
        ? "Calls not executed: {tools}. The model did not repeat them with the authentication YAAM requires."
        : "Call not executed: {tools}. The model did not repeat it with the authentication YAAM requires.";
      summary = t(key, { tools: unexecuted[2] }).replace("{tools}", unexecuted[2]);
    }
    else if (/ERR_ASSERTION|AssertionError|assertion failed|tests? failed|failing tests:/i.test(clean))
      summary = t("One or more verification tests failed.");
    else if (/quota.{0,30}(exceeded|exhausted)|insufficient_quota/i.test(clean))
      summary = t("The provider quota has been reached.");
    else if (/rate.?limit|too many requests|\b429\b/i.test(clean))
      summary = t("The provider temporarily limited requests.");
    else if (/\bENOENT\b|FileNotFoundError|No such file or directory/i.test(clean))
      summary = t("A required file could not be found.");
    else if (/\bEACCES\b|PermissionError|Permission denied|Operation not permitted/i.test(clean))
      summary = t("An operation was blocked by permissions.");
    else if (/\btimeout\b|timed out/i.test(clean)) summary = t("The operation timed out.");
    else if (/Traceback \(most recent call last\)|\n\s*at .+\(.+:\d+:\d+\)/.test(raw))
      summary = t("The execution stopped with a technical error.");
    else if (clean.length > 220 || raw.split("\n").length > 3) {
      // Preserve a short first sentence when it is actually prose. Never cut
      // an unbroken diagnostic blob or stack trace into an apparent cause.
      const sentence = clean.match(/^([^{}<>]{12,180}?[.!?])(?:\s|$)/)?.[1];
      summary = sentence ? t(sentence) : t("The execution failed. Open the details for the recorded diagnostic.");
    }
    if (interrupted && /ERR_ASSERTION|AssertionError|failing tests:/i.test(clean))
      summary += " " + t("The recorded output also contains failed tests.");
    const detail = uncertain
      ? t("Last captured output (failure cause not independently confirmed): {output}").replace("{output}",
        () => raw.replace(/^Last captured output \(failure cause not independently confirmed\):\s*/i, ""))
      : t(raw);
    return { summary: summary || detail, detail, expandable: Boolean(summary && summary !== detail) };
  }

  function render(reason, { t = value => value, resolved = false, document: doc = document } = {}) {
    const info = describe(reason, t);
    const box = doc.createElement("div");
    box.className = "chat-subagent-failure";
    box.setAttribute("role", "status");
    const title = doc.createElement("div");
    title.className = "chat-subagent-failure-title";
    title.textContent = t(resolved ? "Previous execution failure" : "Failure reason");
    const summary = doc.createElement("div");
    summary.className = info.expandable ? "chat-subagent-failure-summary" : "chat-subagent-failure-detail";
    summary.textContent = info.summary;
    box.append(title, summary);
    if (info.expandable) {
      const disclosure = doc.createElement("details");
      disclosure.className = "chat-subagent-failure-disclosure";
      const label = doc.createElement("summary");
      label.textContent = t("Technical details");
      const detail = doc.createElement("pre");
      detail.className = "chat-subagent-failure-detail";
      detail.textContent = info.detail;
      disclosure.append(label, detail);
      box.append(disclosure);
    }
    return box;
  }
  const api = { describe, render };
  if (typeof module === "object" && module.exports) module.exports = api;
  else window.YAAMSubagentFeedback = api;
})();
