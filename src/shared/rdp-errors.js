// Only these engine codes have a public, translatable explanation.
((root) => {
  const messages = Object.freeze({
    RDP_BUSY: "Disconnect the current desktop before connecting again.",
    RDP_DISCONNECTED: "Open the remote desktop in this chat first.",
    RDP_CONNECTING: "The desktop is still connecting.",
    RDP_ENGINE: "The RDP worker stopped responding. Reconnect the desktop.",
    RDP_REQUEST: "Remote desktop request failed.",
    RDP_CHAT_INACTIVE: "Open this chat to use the remote desktop.",
    RDP_PANEL: "The remote desktop panel is unavailable.",
    RDP_PROFILE: "Could not use secure storage for this remote desktop connection.",
    RDP_DEPENDENCIES: "Install engine/requirements-rdp.txt in the Python environment used by YAAM.",
    RDP_CERTIFICATE: "RDP certificate verification failed. Check the hostname and issuer. For a self-signed certificate, verify its SHA-256 fingerprint at the server console and enter it in the connection form.",
    RDP_HOSTNAME: "Could not resolve the RDP hostname.",
    RDP_TIMEOUT: "The RDP connection timed out.",
    RDP_REFUSED: "The remote host refused the RDP connection.",
    RDP_CONNECT: "RDP connection failed. Check the address, TLS certificate, NLA and sign-in details.",
    RDP_NO_FRAME: "Waiting for the first desktop frame.",
    RDP_INPUT: "The remote desktop rejected the input.",
    RDP_CLOSED: "The remote desktop connection closed. Disconnect and try again.",
  });
  if (typeof module === "object" && module.exports) module.exports = messages;
  else root.YAAMRdpErrors = messages;
})(globalThis);
