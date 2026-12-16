/* Catalog lookup shared by Electron and renderer, including engine diagnostics
 * that were formatted before crossing IPC. Never translate arbitrary user text:
 * callers use this only for application labels and diagnostic messages.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.YAAMI18nMessage = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const cache = new WeakMap();
  const slots = /\{\{(\w+)\}\}|\{(\w+)\}/g;
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function interpolate(template, vars = {}) {
    return String(template).replace(slots, (match, double, single) =>
      Object.hasOwn(vars, double || single) ? String(vars[double || single]) : match);
  }
  function placeholders(text) {
    return [...text.matchAll(slots)].map(match => match[1] || match[2]).sort();
  }
  function validTranslation(key, value) {
    if (typeof value !== 'string' || !value.trim()) return false;
    if (!key.includes('{') && !value.includes('{')) return true;
    return placeholders(key).join(',') === placeholders(value).join(',');
  }
  function patterns(table) {
    if (cache.has(table)) return cache.get(table);
    const entries = [];
    for (const key of Object.keys(table)) {
      const names = [], parts = []; let start = 0, prefix = '';
      for (const match of key.matchAll(slots)) {
        if (!names.length) prefix = key.slice(0, match.index);
        names.push(match[1] || match[2]); parts.push(escape(key.slice(start, match.index)), '([\\s\\S]*?)');
        start = match.index + match[0].length;
      }
      if (!names.length || names.length > 4 || key.replace(slots, '').length < 12) continue;
      parts.push(escape(key.slice(start)));
      entries.push({ key, names, prefix, suffix: key.slice(start), match: new RegExp('^' + parts.join('') + '$'), specificity: key.replace(slots, '').length });
    }
    entries.sort((a, b) => b.specificity - a.specificity);
    cache.set(table, entries); return entries;
  }
  function translateMessage(key, table = {}, vars = {}) {
    key = String(key ?? '');
    if (Object.hasOwn(table, key)) return interpolate(table[key], vars);
    // Electron prefixes exceptions rejected by ipcRenderer.invoke with the
    // channel name. Localize the nested error before formatting its wrapper.
    const remote = /^Error invoking remote method '([^'\n]+)': (?:Error: )?(.+)$/.exec(key);
    if (remote && !remote[2].startsWith("Error invoking remote method '")) {
      const format = "Remote operation {method} failed: {detail}";
      return interpolate(table[format] || format, { method: remote[1], detail: translateMessage(remote[2], table) });
    }
    if (key.startsWith('YAAM-engine: ')) {
      const prefix = /^(?:YAAM-engine: )+/.exec(key)[0];
      return prefix + translateMessage(key.slice(prefix.length), table, vars);
    }
    // Preserve foreign CLI output verbatim unless the complete message matches
    // an application-owned catalog template; bound work on large tool logs.
    const multiline = key.includes('\n');
    if (key.length <= 4096 && !Object.keys(vars).length) {
      for (const entry of patterns(table)) {
        if (entry.key.includes('\n') !== multiline) continue;
        if (!key.startsWith(entry.prefix) || !key.endsWith(entry.suffix)) continue;
        const found = entry.match.exec(key);
        if (!found) continue;
        const values = {};
        let valid = true;
        entry.names.forEach((name, index) => {
          if (Object.hasOwn(values, name) && values[name] !== found[index + 1]) valid = false;
          values[name] = found[index + 1];
        });
        if (valid) return interpolate(table[entry.key], values);
      }
    }
    // Match a multiline catalog entry as a whole before translating separate diagnostics.
    if (multiline && key.length <= 65536 && !Object.keys(vars).length) {
      return key.replace(/[^\r\n]+/g, line => {
        const content = line.trim();
        return content ? line.replace(content, () => translateMessage(content, table)) : line;
      });
    }
    return interpolate(key, vars);
  }
  // Older and current hosts use this Italian sentence in native waiting receipts.
  // Translate the host's wrapper and its known detail independently for display.
  function permissionNotice(message, translate) {
    const instruction = " Riporta questa necessità nel tuo output e attendi il padre; YAAM lo notifica.";
    const hasInstruction = message.endsWith(instruction);
    const need = hasInstruction ? message.slice(0, -instruction.length) : message;
    const match = /^Necessito di (.+)\.$/.exec(need);
    let label = translate(need);
    if (match) {
      const detail = match[1];
      const access = /^accesso (read|create|write|delete) a (.+)$/.exec(detail);
      let localized = detail;
      if (access) localized = interpolate(translate("accesso {level} a {paths}"), { level: access[1], paths: access[2] });
      else if (detail.startsWith("autorizzazione per ") || detail.startsWith("accesso al tool ") || detail === "ulteriori autorizzazioni") localized = translate(detail);
      label = interpolate(translate("Necessito di {detail}."), { detail: localized });
    }
    return hasInstruction
      ? interpolate(translate("{message} Riporta questa necessità nel tuo output e attendi il padre; YAAM lo notifica."), { message: label })
      : label;
  }
  // Only YAAM's error field (or a fallback emitted by the transcript writer)
  // belongs to the application. Preserve command output and unrelated fields.
  function toolDiagnostic(chunk, translate) {
    if (chunk?.type !== 'tool' || chunk.note || !/^(Error|Result) · /.test(chunk.title)) return null;
    const source = String(chunk.text || '').trim();
    if (!source || source.length > 65536) return null;
    const fence = /^(`+)([\s\S]*?)\1$/.exec(source);
    const plain = fence ? fence[2].replace(/^json[ \t]*\r?\n/i, '').trim() : source;
    const error = chunk.title.startsWith('Error · ');
    const translatedText = () => {
      const label = translate(plain);
      return label === plain ? null : label;
    };
    if (error && ['Tool execution failed.', 'File changes failed.'].includes(plain)) return translatedText();
    if (!/^(Error|Result) · (?:mcp[_.:]+)?YAAM[_:.]/i.test(chunk.title)) return null;
    if (plain.startsWith('{')) {
      try {
        const data = JSON.parse(plain);
        const denied = data.granted === false || data.decision === 'deny' || data.waitingForParent === true;
        const field = typeof data.error === 'string' ? 'error' : data.ok === false && typeof data.detail === 'string' ? 'detail'
          : denied && typeof data.message === 'string' ? 'message' : '';
        if (!field) return null;
        const label = field === 'message' ? permissionNotice(data[field], translate) : translate(data[field]);
        if (label === data[field]) return null;
        return JSON.stringify({ ...data, [field]: label }, null, 2);
      } catch { return null; }
    }
    return error ? translatedText() : null;
  }
  return { interpolate, translateMessage, toolDiagnostic, placeholders, validTranslation };
});
