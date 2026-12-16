const path = require("path");

function applicationVersion() {
  try {
    const version = require(path.join(__dirname, "..", "..", "package.json")).version;
    if (typeof version === "string" && version.trim()) return version.trim();
  } catch {
    // The package file is beside the app when it starts from source.
  }
  return "0.0.1";
}

module.exports = { applicationVersion };
