async function microphoneAccess(platform, preferences) {
  if ((platform === "win32" || platform === "darwin") && preferences?.getMediaAccessStatus) {
    const status = preferences.getMediaAccessStatus("microphone");
    if (status === "denied" || status === "restricted") return false;
    if (platform === "darwin" && status !== "granted" && preferences.askForMediaAccess) {
      return preferences.askForMediaAccess("microphone");
    }
  }
  return true;
}

module.exports = { microphoneAccess };
