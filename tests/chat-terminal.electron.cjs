/* Two hidden YAAM instances in sequence. The CLI peer is local and offline.
 * Both the model (stdio MCP + hook) and the keyboard (xterm + IPC) use a real PTY.
 * npm run build:css && node_modules/.bin/electron tests/chat-terminal.electron.cjs
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { app } = require("electron");
const phase = process.env.YAAM_TERMINAL_TEST_PHASE;
const owner = "chat-terminal-owner", other = "chat-terminal-other";
const fixture = path.join(__dirname, "fixtures", "chat-terminal-provider.py");
const model = "terminal-fixture";

async function driver() {
  const parent = fs.mkdtempSync(path.join(process.env.YAAM_CODE_TMPDIR || os.tmpdir(), "yaam-term-"));
  app.dock?.hide();
  app.setPath("userData", path.join(parent, "driver"));
  try {
    for (const stage of ["write", "restore"]) {
      const child = spawn(process.execPath, [__filename], { stdio: "inherit", env: {
        ...process.env, YAAM_TERMINAL_TEST_PHASE: stage, YAAM_CODE_TMPDIR: parent,
      } });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 120000);
      const [code] = await once(child, "exit");
      clearTimeout(timeout);
      assert.equal(code, 0, stage);
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function exercise() {
  delete process.env.YAAM_ENGINE_URL;
  delete process.env.YAAM_ENGINE_TOKEN;
  const restoring = phase === "restore", saved = path.join(process.env.YAAM_CODE_TMPDIR, "scratch.txt");
  const firstItem = path.join(process.env.YAAM_CODE_TMPDIR, "first-item.json");
  const h = require("./code-editor-app.cjs").launch({
    language: "it", connectors: { claude: "connected" },
    reuse: restoring ? fs.readFileSync(saved, "utf8") : undefined,
    beforeMain({ project, scratch, home }) {
      process.env.ZDOTDIR = home;
      if (!restoring) {
        fs.writeFileSync(saved, scratch);
        for (const id of [owner, other]) {
          const folder = path.join(project, "YAAM-data", "chats", id);
          fs.mkdirSync(folder, { recursive: true });
          fs.writeFileSync(path.join(folder, id + ".json"), JSON.stringify({
            id, titleEdited: true, title: id, provider: "claude", model, effort: "high",
            permissionMode: id === other ? "claude:manual" : "claude:bypassPermissions",
            messages: [{ role: "user", content: "PROMPT-" + id }, { role: "assistant", content: "OK-" + id, status: "complete" }],
          }));
        }
      }
      require("./fixtures/claude-offline.cjs")(model, fixture, path.join(scratch, "terminal.json"));
    },
  });
  const { page, until } = h;
  const dom = (fn, ...args) => page("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
  const click = selector => dom(s => {
    const b = document.querySelector(s);
    if (!b?.getClientRects().length || b.disabled) throw Error("Controllo non disponibile " + s);
    b.click();
  }, selector);
  const seen = selector => dom(s => !!document.querySelector(s)?.getClientRects().length, selector);
  const action = name => '[data-terminal-action="' + name + '"]';
  const screen = () => dom(() => [...document.querySelectorAll(".chat-terminal-screen .xterm-rows")].map(e => e.textContent).join("\n"));
  const text = s => dom(s => document.querySelector(s)?.textContent || "", s);
  const waitFor = (selector, label) => until(() => seen(selector), label || selector);
  const nameInput = "#chat-terminal-name", nameError = "#chat-terminal-rename-error:not([hidden])";
  async function editName(card) {
    const previous = await text(card + " .chat-terminal-title");
    await click(card + " " + action("rename"));
    await waitFor("#chat-terminal-rename-dialog[open] input");
    assert.equal(await dom(() => document.activeElement.id), "chat-terminal-name");
    assert.equal(await dom(() => {
      const box = document.activeElement;
      return box.value.slice(box.selectionStart, box.selectionEnd);
    }), previous);
  }
  async function saveName(value, problem = "", keyboard = false) {
    await dom((selector, value) => {
      const input = document.querySelector(selector);
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, nameInput, value);
    if (keyboard) {
      h.win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
      h.win.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
      h.win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    } else await click('#chat-terminal-rename-form [type="submit"]');
    if (problem) {
      await until(async () => (await text(nameError)).includes(problem), problem);
      assert.equal(await dom(() => document.activeElement.getAttribute("aria-invalid")), "true");
    } else await until(() => dom(() => !document.querySelector("#chat-terminal-rename-dialog").open), "nome salvato");
  }
  async function open(id, content = "OK-" + id) {
    const link = '[data-chat-id="' + id + '"] .chat-history-open';
    await waitFor(link);
    await click(link);
    await until(() => dom((id, content) => YAAMChat.active().id === id &&
      (!content || document.getElementById("chat-thread").textContent.includes(content)), id, content), id);
  }
  async function ask(input, answer, decisions = []) {
    await dom(input => {
      const box = document.getElementById("chat-input");
      box.focus();
      box.value = input;
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }, input);
    await waitFor("#chat-send:enabled");
    await click("#chat-send");
    for (const [command, decision, whilePending] of decisions) {
      await until(async () => (await text(".chat-interaction-detail")).includes(command), "richiesta " + command);
      assert.match(await text(".chat-interaction-tool"), /YAAM_chat_terminal_sys.write_terminal/);
      if (whilePending) await whilePending();
      await click('[data-chat-interaction-action="' + decision + '"]');
    }
    await until(async () => {
      const error = path.join(h.scratch, "terminal.error");
      if (fs.existsSync(error)) throw Error(fs.readFileSync(error, "utf8"));
      const problem = await text("#chat-thread .chat-error");
      if (problem) throw Error(problem);
      return dom(value => !window.YAAMChat.active().isRunning && document.getElementById("chat-thread").textContent.includes(value), answer);
    }, answer, 35000);
  }
  async function type(command) {
    await waitFor(".chat-terminal-card.is-running .xterm-helper-textarea");
    await dom(() => document.querySelector(".chat-terminal-card.is-running .xterm-helper-textarea").focus());
    for (const keyCode of command) h.win.webContents.sendInputEvent({ type: "char", keyCode });
    for (const type of ["keyDown", "keyUp"]) h.win.webContents.sendInputEvent({ type, keyCode: "Return" });
  }
  try {
    await h.start();
    await waitFor("#nav-chat");
    await click("#nav-chat");
    await open(owner);
    if (!restoring) await ask("APRI", "PRONTO_181");
    const id = JSON.parse(fs.readFileSync(path.join(h.scratch, "terminal.json"))).id;
    const card = '[data-terminal-id="' + id + '"]';
    await waitFor(card);
    const command = restoring ? "REPLY_628" : "MODEL_181";
    await until(async () => (await screen()).includes(command), "output dello stesso PTY in xterm");
    assert.ok((await text(card + " .chat-terminal-activity")).includes("echo " + command));
    assert.equal(await dom(() => document.querySelectorAll(".chat-terminal-card").length), restoring ? 2 : 1);
    assert.equal(await text(card + " .chat-terminal-title"), restoring ? "Server locale" : "Sessione condivisa");
    const pencil = card + " " + action("rename");
    assert.match(await dom(s => getComputedStyle(document.querySelector(s).firstElementChild).maskImage, pencil), /icons\/edit\.png/);
    assert.ok(await dom(s => {
      const edit = document.querySelector(s), title = edit.previousElementSibling, shell = title.previousElementSibling;
      return edit.title.includes("Rinomina terminale") && shell.classList.contains("chat-terminal-shell") &&
        title.classList.contains("chat-terminal-title") && shell.offsetWidth > 0 && title.offsetWidth > 0 &&
        shell.getBoundingClientRect().right < title.getBoundingClientRect().left &&
        title.getBoundingClientRect().right < edit.getBoundingClientRect().left;
    }, pencil), "shell, nome e matita nell'ordine indicato");
    if (!restoring) {
      await type("echo USER_427");
      await until(async () => (await screen()).split("USER_427").length >= 3, "comando ed esito da tastiera");
      await editName(card);
      await saveName("   ", "Inserisci un nome");
      await saveName("x".repeat(101), "100");
      await click("#chat-terminal-rename-cancel");
      assert.equal(await text(card + " .chat-terminal-title"), "Sessione condivisa");
      await editName(card);
      await saveName("  Demo   YAAM ", "", true);
      assert.equal(await text(card + " .chat-terminal-title"), "Demo YAAM");
      await click(action("terminals"));
      await waitFor(action("go"));
      assert.equal(await text(action("go") + " .chat-terminal-title"), "Demo YAAM");
      await click(action("terminals"));
      await click(action("fold"));
      await ask("Leggi il terminale Demo YAAM", "LETTO_427");
      await waitFor(action("show"));
      assert.match(await text(".chat-terminal-preview"), /echo REPLY_628/);
      await editName(card);
      await saveName("Server locale");
      assert.match(await text(".chat-terminal-notice .chat-terminal-title"), /Server locale/);
      await click(action("show"));
      await until(async () => (await screen()).includes("REPLY_628"), "ritorno all’input del modello");
      assert.equal(await seen(action("show")), false);
      await open(other);
      assert.equal(await seen(card), false);
      assert.equal((await dom((other, id) => YAAM.chatTerminal(other, "read_terminal", { terminal_id: id }), other, id)).ok, false);
      await ask("APPROVA", "APPROVATO_426", [
        ["DENIED_917", "deny"],
        ["STALE_396", "allow", async () => {
          await type("echo DURING_621");
          await until(async () => (await screen()).split("DURING_621").length >= 3, "tastiera durante l'approvazione");
        }],
        ["ALLOWED_426", "allow"],
      ]);
      await until(async () => (await screen()).includes("ALLOWED_426"), "comando approvato");
      assert.doesNotMatch(await screen(), /DENIED_917|STALE_396/);
      console.log("PASS rifiuto, input umano durante l'approvazione, rilevamento del conflitto e nuovo invio");
      await open(owner);
      await waitFor(card + ".is-running");
      await until(async () => (await screen()).includes("USER_427"), "ritorno nella chat");
      await click(action("history"));
      await waitFor(".chat-terminal-entries");
      assert.match(await text(".chat-terminal-entries"), /MODEL_.*181/s);
      assert.match(await text(".chat-terminal-entries"), /USER_427/);
      await click(action("return"));
      if (process.platform !== "win32") {
        await type("echo RUN_$((10+8)); sleep 25");
        await until(async () => (await screen()).includes("RUN_18"), "programma in primo piano");
        await click(action("interrupt"));
        await type("echo INTERRUPTED_$((4+3))");
        await until(async () => (await screen()).includes("INTERRUPTED_7"), "interruzione dalla scheda");
      }
      await click(action("expand"));
      assert.equal(await seen(card + ".is-expanded"), true);
      await click(action("fold"));
      assert.equal(await seen(card + " .xterm"), false);
      await click(action("fold"));
      await until(async () => (await screen()).includes("USER_427"), "ripristino dopo compressione");
      await click(action("terminals"));
      await waitFor(action("new"));
      await click(action("new"));
      await until(() => dom(() => document.querySelectorAll(".chat-terminal-card.is-running").length === 2), "seconda shell");
      await click('.chat-terminal-card:not(' + card + ') ' + action("stop"));
      await waitFor('.chat-terminal-card:not(' + card + ') ' + action("restart"));
      const stoppedCard = '.chat-terminal-card:not(' + card + ')';
      assert.equal(await text(stoppedCard + " .chat-terminal-title"), "Terminale 2");
      await editName(stoppedCard);
      await saveName(" SERVER  locale ", "già questo nome");
      assert.equal(await text(stoppedCard + " .chat-terminal-title"), "Terminale 2");
      await saveName("Demo YAAM");
      await click(action("terminals"));
      await waitFor(action("go"));
      assert.deepEqual(await dom(() => [...document.querySelectorAll('.chat-terminal-menu [data-terminal-action="go"] .chat-terminal-title')]
        .map(row => row.textContent)), ["Server locale", "Demo YAAM"]);
      await click(action("terminals"));
      console.log("PASS matita Icons8, invio, annullamento, avviso e menu, nome duplicato e rinomina a terminale fermo");
      console.log("PASS terminale condiviso, input bidirezionale, cambio chat, cronologia e seconda shell");
      await click("#chat-new");
      await until(() => dom(owner => YAAMChat.active().id !== owner, owner), "chat vuota");
      const empty = await dom(() => YAAMChat.active().id);
      const file = path.join(h.project, "YAAM-data", "chats", empty, empty + ".json");
      await click(action("terminals"));
      await waitFor(action("new"));
      assert.equal(fs.existsSync(file), false, "la sola apertura del menu non crea un archivio");
      await click(action("new") + (process.platform === "win32" ? '[data-shell-id="cmd"]' : '[data-shell-id="sh"]'));
      await waitFor(".chat-terminal-card.is-running");
      await waitFor(".chat-terminal-size");
      await until(async () => !!await text(".chat-terminal-size"), "xterm attivo");
      await type("echo EMPTY_721");
      await until(async () => (await screen()).split("EMPTY_721").length >= 3, "primo elemento della chat");
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).messages, []);
      const emptyId = await dom(() => document.querySelector(".chat-terminal-card").dataset.terminalId);
      fs.writeFileSync(firstItem, JSON.stringify({ empty, emptyId }));
      if (process.platform !== "win32") {
        // A TUI can keep a fixed first row while overwriting a second row
        // for longer than a full replay page. Preserve that screen on hide.
        const command = "printf '\\033[?1049h\\033[2J\\033[HSCHERMO_%s\\n' 352; read -r start; " +
          "awk 'BEGIN { for (i=0;i<14000;i++) printf \"\\033[2;1HUPDATE_%05d\",i }'; " +
          "read -r answer; printf '\\033[?1049lFINE_%s\\n' \"$answer\"\r";
        const result = await dom((chat, id, text) => YAAM.chatTerminal(chat, "write_terminal", { terminal_id: id, text }),
          empty, emptyId, command);
        assert.ok(result.ok, result.error);
        await until(async () => (await screen()).includes("SCHERMO_352"), "buffer alternativo");
        await type("start");
        await until(async () => (await screen()).includes("UPDATE_13999"), "schermo interattivo oltre la prima pagina");
        await click(action("fold"));
        await click(action("fold"));
        await until(async () => (await screen()).includes("UPDATE_13999"), "ripristino dell'ultimo aggiornamento");
        assert.match(await screen(), /SCHERMO_352/);
        await type("624");
        await until(async () => (await screen()).includes("FINE_624"), "ritorno alla shell dal buffer alternativo");
        console.log("PASS programma a schermo intero, 14.000 aggiornamenti e ripristino");
      }
      for (const draft of ["Una bozza da cancellare", ""]) {
        await dom(value => {
          const box = document.getElementById("chat-input");
          box.value = value;
          box.dispatchEvent(new Event("input", { bubbles: true }));
          return YAAMChat.flushPendingState();
        }, draft);
      }
      await open(owner);
      await waitFor(card + ".is-running");
      await open(empty, "");
      await waitFor('[data-terminal-id="' + emptyId + '"].is-running');
      await until(async () => (await screen()).includes("EMPTY_721"), "ritorno nella chat senza messaggi");
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).messages, []);
      console.log("PASS terminale come primo elemento, cancellazione della bozza e cambio chat");
    } else {
      assert.equal(await seen(card + ".is-running"), false);
      assert.equal(await dom(() => document.querySelectorAll(".chat-terminal-card.is-running").length), 0);
      // Open the menu on the very same tick as chat selection, before the saved list returns.
      const immediate = await dom(async id => {
        const root = document.body.appendChild(document.createElement("section"));
        root.appendChild(document.createElement("div")).className = "chat-composer-collapse-controls";
        const ready = Promise.withResolvers();
        const view = YAAMChatTerminals.create({ root, thread: root, readOnly: () => false,
          refresh: ready.resolve, error: ready.reject });
        try {
          view.select({ id });
          root.querySelector(".chat-terminal-jump").click();
          await ready.promise;
          return [...root.querySelectorAll('.chat-terminal-menu:popover-open [data-terminal-action="go"] .chat-terminal-title')]
            .map(row => row.textContent);
        } finally { view.destroy(); root.remove(); }
      }, owner);
      assert.deepEqual(immediate, ["Server locale", "Demo YAAM"]);
      console.log("PASS menu aperto prima del recupero dei nomi salvati");
      await ask("Rileggi il terminale Server locale", "RIPRISTINATO_427");
      await click(card + " " + action("restart"));
      await waitFor(card + ".is-running");
      await type("echo FRESH_819");
      await until(async () => (await screen()).split("FRESH_819").length >= 3, "nuova shell sullo stesso ID");
      const currentScreen = () => text(card + " .xterm-rows");
      assert.doesNotMatch(await currentScreen(), /MODEL_181|USER_427|REPLY_628|Session restored|Sessione ripristinata/);
      assert.equal(await seen(card + " .chat-terminal-activity"), false);
      await click(card + " " + action("history"));
      await waitFor(card + " .chat-terminal-entries");
      const savedOutput = await text(card + " .chat-terminal-entries");
      assert.equal(savedOutput.split("USER_427").length, 3, "i comandi non vengono rieseguiti al riavvio");
      assert.ok(savedOutput.includes("FRESH_819"));
      await click(card + " " + action("return"));
      await click(card + " " + action("stop"));
      await waitFor(card + " " + action("restart"));
      await click(card + " " + action("restart"));
      await waitFor(card + ".is-running");
      await type("echo FRESH_820");
      for (const remount of [false, true]) {
        if (remount) {
          await click(card + " " + action("fold"));
          await click(card + " " + action("fold"));
        }
        await until(async () => (await currentScreen()).split("FRESH_820").length >= 3, "ultimo avvio della shell");
        assert.doesNotMatch(await currentScreen(), /FRESH_819|REPLY_628|Session restored|Sessione ripristinata/);
      }
      await click(card + " " + action("history"));
      await waitFor(card + " .chat-terminal-entries");
      assert.match(await text(card + " .chat-terminal-entries"), /USER_427.*FRESH_819.*FRESH_820/s);
      console.log("PASS due riavvii, scheda ricostruita senza sovrapposizioni e cronologia completa");
      console.log("PASS nuovo processo YAAM, rilettura MCP e riavvio esplicito senza riesecuzione");
      const { empty, emptyId } = JSON.parse(fs.readFileSync(firstItem, "utf8"));
      await open(empty, "");
      const onlyCard = '[data-terminal-id="' + emptyId + '"]';
      await waitFor(onlyCard + " " + action("restart"));
      await until(async () => (await screen()).includes("EMPTY_721"), "cronologia della chat senza messaggi");
      await click(onlyCard + " " + action("restart"));
      await waitFor(onlyCard + ".is-running");
      if (process.platform !== "win32") {
        // Stop sh mid-draw with a hidden cursor and an unfinished OSC.
        // The next prompt must start with the normal buffer and cursor.
        const partial = "printf '\\033[?1049h\\033[2J\\033[H\\033[?25lOLD_%s\\033]0;unfinished' 804; read -r wait\r";
        const sent = await dom((chat, id, text) => YAAM.chatTerminal(chat, "write_terminal", { terminal_id: id, text }),
          empty, emptyId, partial);
        assert.ok(sent.ok, sent.error);
        await until(async () => (await screen()).includes("OLD_804"), "disegno incompleto");
        assert.equal(await seen(onlyCard + " .xterm-cursor"), false);
        await click(onlyCard + " " + action("stop"));
        await waitFor(onlyCard + " " + action("restart"));
        await click(onlyCard + " " + action("restart"));
        await waitFor(onlyCard + ".is-running");
        await type("echo RESET_805");
        await until(async () => (await screen()).split("RESET_805").length >= 3, "prompt dopo arresto a schermo intero");
        assert.doesNotMatch(await screen(), /OLD_804|EMPTY_721/);
        assert.ok(await seen(onlyCard + " .xterm-cursor"), "il cursore torna visibile");
      }
      await open(owner);
      const removed = await dom(id => YAAM.deleteChat(id), empty);
      assert.ok(removed.ok, JSON.stringify(removed));
      assert.equal(fs.existsSync(path.join(h.project, "YAAM-data", "chats", empty)), false);
      assert.equal((await dom((chat, id) => YAAM.chatTerminal(chat, "read_terminal", { terminal_id: id }),
        empty, emptyId)).ok, false);
      assert.ok((await dom((chat, id) => YAAM.chatTerminal(chat, "read_terminal", { terminal_id: id }),
        owner, id)).terminal.running);
      console.log("PASS recupero della chat senza messaggi ed eliminazione del solo terminale associato");
    }
    const archive = path.join(h.project, "YAAM-data", "chats", owner, owner + ".json");
    assert.ok(!fs.readFileSync(archive, "utf8").includes("USER_427"));
    assert.deepEqual(h.native.consoleErrors.filter(s => /TypeError|ReferenceError|SyntaxError|chat-terminals/.test(s)), []);
  } catch (error) {
    if (h.win) console.error(await dom(() => document.getElementById("chat-thread")?.innerText.slice(-1300)).catch(String), h.native.consoleErrors);
    throw error;
  }
  await page("document.getElementById('nav-close-project').click(); 0");
  await until(() => !h.win.webContents.isLoading() && h.win.webContents.getURL().endsWith("index.html"), "chiusura progetto");
}

(phase ? exercise() : driver()).then(() => app.exit(0), error => { console.error(error.stack); app.exit(1); });
