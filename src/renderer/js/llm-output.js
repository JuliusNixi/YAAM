/* Electron and Python GUI both display HTML returned by engine.rendering. */
(() => {
  const parseTranscript = (source, options = {}) => YAAMRenderRequest("transcript", source, options) || [];
  const answerText = source => YAAMRenderRequest("answer", source) || "";
  // Legacy tool-only agents lack the digest now supplied with live updates.
  // Recover it only when building context/compaction, never during typing or
  // streaming. Cache bounded original strings so repeated sends do not parse
  // unchanged historical transcripts again.
  const activities = new Map();
  const MAX_ACTIVITY_CACHE_CHARS = 2 * 1024 * 1024;
  let activityChars = 0;
  function subagentActivity(source) {
    if (typeof source !== "string" || !source.trim()) return "";
    if (activities.has(source)) {
      const value = activities.get(source);
      activities.delete(source); activities.set(source, value);
      return value;
    }
    const value = YAAMRenderRequest("subagent_activity", source);
    if (typeof value !== "string") return "";
    if (source.length <= MAX_ACTIVITY_CACHE_CHARS) {
      while (activities.size >= 64 || activityChars + source.length > MAX_ACTIVITY_CACHE_CHARS) {
        const oldest = activities.keys().next().value;
        activities.delete(oldest); activityChars -= oldest.length;
      }
      activities.set(source, value); activityChars += source.length;
    }
    return value;
  }
  const formatHtml = (source, options = {}) => YAAMRenderRequest("output", source, options);
  const formatChunks = (chunks, options = {}) => formatHtml("", { ...options, chunks });
  window.YAAMLlmOutput = Object.freeze({ parseTranscript, answerText, subagentActivity, formatHtml, formatChunks });
  window.formatExecutionHtml = formatHtml;
})();
