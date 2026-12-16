const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const { createHash } = require("node:crypto");
const net = require("node:net");

// Keep the kernel handle in Electron so engine restarts, profile changes and
// renderer reloads do not affect ownership. Process exit releases the handle.
async function acquireProjectLock(folder, current) {
  const stat = await fs.stat(folder, { bigint: true });
  const key = stat.ino ? stat.dev + "-" + stat.ino : await fs.realpath(folder);
  if (current?.key === key) return current;

  if (process.platform === "darwin") {
    // Darwin's open(2) supports O_EXLOCK, which Node does not export by name.
    const O_EXLOCK = 0x20;
    try {
      const handle = await fs.open(folder, constants.O_DIRECTORY | constants.O_NONBLOCK | O_EXLOCK);
      return { key, release: () => handle.close() };
    } catch (error) {
      if (error.code === "EAGAIN" || error.code === "EWOULDBLOCK") return null;
      throw error;
    }
  }

  // Both a Windows named pipe and a Linux abstract socket have a kernel-owned
  // name. Neither leaves a pathname to clean up or reclaim after a crash.
  const name = "yaam-project-" + createHash("sha256").update(key).digest("hex");
  const address = process.platform === "win32" ? "\\\\.\\pipe\\" + name : "\0" + name;
  const server = net.createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, resolve);
    });
  } catch (error) {
    if (error.code === "EADDRINUSE") return null;
    throw error;
  }
  server.unref();
  return { key, release: () => new Promise(resolve => server.close(resolve)) };
}

module.exports = { acquireProjectLock };
