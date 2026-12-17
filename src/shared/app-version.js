const { version, yaamReleaseChannel } = require("../../package.json");

function applicationVersion() {
  return version;
}

// Project metadata, native installers and update comparisons use the numeric
// version. Only user-facing labels include the release channel.
function versionLabel() {
  return yaamReleaseChannel ? `${version} (${yaamReleaseChannel})` : version;
}

module.exports = { applicationVersion, versionLabel };
