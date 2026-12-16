(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.YAAMChatIdentifierColors = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // Similar luminance keeps these hues distinct on both light and dark history
  // backgrounds, including the selected/hovered row. A saved choice is stable.
  const IDENTIFIER_COLORS = Object.freeze([
    "#d34f4f", "#c55e31", "#a57229", "#8d7c23", "#6c8421", "#3d8d23",
    "#238e3e", "#238b69", "#248791", "#2f81bc", "#5776d5", "#7d6bda",
    "#a25bd6", "#cd36cd", "#d04596", "#d24c6e",
  ]);

  function normalizeIdentifierColor(value) {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
  }

  function randomIdentifierColor(randomInt = size => Math.floor(Math.random() * size)) {
    const index = randomInt(IDENTIFIER_COLORS.length);
    if (!Number.isInteger(index) || index < 0 || index >= IDENTIFIER_COLORS.length) throw new Error("Invalid identifier color index");
    return IDENTIFIER_COLORS[index];
  }

  return { IDENTIFIER_COLORS, normalizeIdentifierColor, randomIdentifierColor };
});
