const {createInterface} = require("node:readline");
const {fileURLToPath} = require("node:url");
const path = require("node:path");

// A single engine clock serves all application windows. Closing a pane cancels
// its callbacks. A lost connection replays only deadlines still owned by a view.
function registerClock({app, ipcMain, projectPage}) {
  const entries = new Map(), owners = new Map();
  let child, launching = false, retry, quitting = false, delay = 250;
  const send = command => child?.stdin.write(JSON.stringify(command) + "\n");
  function idle() {
    if (entries.size) return;
    clearTimeout(retry);
    retry = null;
    const previous = child;
    child = null;
    previous?.stdin.end();
  }
  function restart() {
    if (!entries.size || retry || quitting) return;
    retry = setTimeout(() => { retry = null; void start(); }, delay);
    retry.unref?.();
    delay = Math.min(delay * 2, 10000);
  }
  async function start() {
    if (child || launching || retry || quitting) return;
    launching = true;
    try {
      const {streamLauncher} = require("./engine-service");
      const launch = await streamLauncher("clock", ["-u","-m","engine.chat_clock"], require("./engine").resolvePythonAsync);
      if (!launch || !entries.size || quitting) return;
      const process = launch({cwd: require("./paths").ENGINE_CWD, stdio:["pipe","pipe","ignore"], windowsHide:true});
      child = process;
      const lost = () => {
        if (child !== process) return;
        child = null;
        process.stdin.destroy();
        restart();
      };
      process.on("error", lost);
      process.once("close", lost);
      process.stdin.on("error", lost);
      process.stdout.on("error", lost);
      process.stderr?.resume();
      createInterface({input: process.stdout}).on("line", line => {
        if (child !== process) return;
        let key;
        try { key = JSON.parse(line).id; } catch { return; }
        const entry = entries.get(key);
        if (!entry) return;
        entries.delete(key);
        if (!entry.sender.isDestroyed()) entry.sender.send("chat:clock-due", entry.token);
        delay = 250;
        idle();
      });
      for (const [id, entry] of entries) send({command:"arm", id, at:entry.at});
    } catch { restart(); }
    finally { launching = false; if (!child) restart(); }
  }
  ipcMain.on("chat:clock", (event, token, at) => {
    const sender = event.sender;
    if (quitting || event.senderFrame !== sender.mainFrame || typeof token !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(token)) return;
    try { if (path.resolve(fileURLToPath(event.senderFrame.url)) !== path.resolve(projectPage())) return; }
    catch { return; }
    const key = sender.id + "-" + token;
    if (at === null) {
      if (entries.delete(key)) send({command:"disarm",id:key});
      idle();
      return;
    }
    if (!Number.isSafeInteger(at)) return;
    if (!owners.has(sender.id)) {
      const cleanup = () => {
        for (const [id, entry] of entries) if (entry.sender === sender) {
          entries.delete(id);
          send({command:"disarm",id});
        }
        idle();
      };
      owners.set(sender.id, sender);
      sender.on("did-start-navigation", (_event,_url,inPlace,mainFrame) => { if (mainFrame && !inPlace) cleanup(); });
      sender.once("destroyed", () => { owners.delete(sender.id); cleanup(); });
    }
    entries.set(key,{sender,token,at});
    if (child) send({command:"arm",id:key,at});
    else void start();
  });
  app.on("will-quit", () => { quitting = true; entries.clear(); idle(); });
}

module.exports = {registerClock};
