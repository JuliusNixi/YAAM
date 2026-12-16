(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatAvatar = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  function normalizeAvatarEmoji(value) {
    if (typeof value !== "string" || value.length > 64) return null;
    const emoji = value.trim();
    if (!emoji) return "";
    if ([...segments.segment(emoji)].length !== 1
      || !/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(emoji)
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(emoji)) return null;
    return emoji;
  }
  return { normalizeAvatarEmoji };
});
