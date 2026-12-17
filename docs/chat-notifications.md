# Chat notifications

YAAM shows a notification of the operating system when a chat finishes a response and when a chat waits for the person: an approval of a tool, a file access request or questions of the model. Each system uses its own facility with the same rules: the Notification Center on macOS, toasts (kept in the Action Center) on Windows, and the desktop notification service (libnotify over D-Bus) on Linux.

| Notification | Title | Body |
|---|---|---|
| Finished response | the chat's title | the beginning of the last message of the answer: the text after its last reasoning or tool block, as plain text (Markdown removed) |
| Failed response | the chat's title | the specific provider diagnostic; the localized error key is used only when no detail is available |
| Request waiting for the person | the chat's title | a summary: "Approval required: Bash — Run the unit tests · npm test", "File access request: /path · Read, create and change in place", "Your input is needed: Which style? (+1)" |

Texts become one line (control characters and line breaks collapse); the title is cut at 80 characters and the body at 200. A response stopped by the user notifies nothing; a request notifies once, even if the provider repeats it.

Notifications accumulate: every notification has its own identifier, and several chats that finish produce several notifications, each opening its own chat.

A click on a notification brings YAAM forward (in front of the other windows), restores its window when it was minimized, lets the system switch to the virtual desktop (Space) that shows YAAM, shows the Chat section and opens the chat of the notification. For a request, the chat scrolls to the requests awaiting a response. A notification of an earlier session opens its chat when it belongs to the open project, otherwise it only brings YAAM forward.

Clicking a notification removes the notifications already posted by the same chat and project, including earlier responses and requests. Opening that chat directly, selecting its pane, or returning to the Chat section also clears its notifications. Other chats and projects are preserved. Dismissal works even in Never mode; a response requested after dismissal remains eligible to notify.

## Preference

**Settings › General › Chat notifications** offers three modes, saved as `notifications` in `~/.YAAM/YAAM-general-settings.json`:

| Mode | Behaviour |
|---|---|
| Always (default) | every finished response and every request notifies, whatever the state of the window |
| Only when YAAM is in the background | notifies while YAAM is not in the foreground: its window is not focused, is minimized or hidden, or is on a virtual desktop that no screen shows |
| Never | no notification |

Older settings files gain the field with the default value; an unknown value falls back to it.

## How it works

- The renderer (`chat.js`) reports every finished turn (`notifyResponseFinished`, with `lastAnswerMessage`) and every new request (`receiveInteraction` → `notifyInteraction`) through `window.YAAM.notifyResponse` and `window.YAAM.notifyInteraction`. The texts come from `src/shared/chat-notification-text.js`: the last message of the transcript's chunks, the summary of a request (translated where YAAM knows the text; requests are never read as Markdown) and the Markdown-to-text conversion of responses.
- The main process (`src/main/chat-notifications.js`) applies the preference, flattens the texts, shows the notification and keeps every notification object referenced until it is clicked or dismissed (macOS withdraws a native notification when its object is garbage-collected, and every system loses the click). A click restores and focuses the window (`bringWindowBack` in `main.js`) and sends `chat:open`; the chat workspace switches to the Chat section and opens the conversation (`reveal: "requests"` for a request).
- **YAAM in the foreground** (`windowInForeground` in `main.js`): the window has the focus, is visible, not minimized, its page is not hidden, and on macOS the window server reports it on screen. macOS leaves the key window to an application whose Space the person switched away from, so the helper's `--window-state <CGWindowID>` answers whether the window is on the active Space.
- **Windows**: toasts need an AppUserModelID (`main.js`: the executable path for `electron .`, `com.YAAM.app` for a packaged build); Electron registers the Start menu shortcut and the toast activator. Every toast carries `type=click&tag=<id>&yaam=1&chat=<id>&project=<key>&kind=<kind>` as launch arguments (`toastXml`), so `Notification.handleActivation` opens the right chat for a toast clicked in the Action Center after its object was released or YAAM restarted. A toast refused with the custom XML is shown again with Electron's default one. A click reported twice (in the process and through the activator) counts once.
- **Linux**: Electron's libnotify notification with its default action; the click uses the notification server's activation token, so the window manager brings the window and its workspace forward.
- **macOS**: a signed build uses Electron's native notification. macOS refuses it (`UNErrorDomain 1`) to YAAM started from source, because npm starts Electron directly instead of through LaunchServices. After the first refusal YAAM uses its **notification helper**:
  - `scripts/macos-notifier.m`, built by `scripts/macos-app-name.js` (run by `npm install` and `npm start`) into `node_modules/.yaam/YAAM Notifications.app`: an application named "YAAM" (bundle `com.YAAM.notifications`, ad-hoc signed, no Dock icon) with the development app's icon.
  - `src/main/macos-notifier.js` starts it with `open -g` the first time a notification is shown; macOS then asks once whether "YAAM" may send notifications. The helper serves a Unix socket in the per-user temporary folder (`getconf DARWIN_USER_TEMP_DIR`) and exchanges one JSON object per line with every YAAM process.
  - A click wakes the helper (macOS starts it again if it had quit). Since macOS 14 an application becomes active only when the active one yields to it, and the helper is usually not active when its notification is clicked: it activates itself (the click is the person's action on it), yields to the YAAM process that posted the notification and activates it, then opens YAAM through LaunchServices as a click on its Dock icon would (only when YAAM is the one process started from its bundle, so another process of the same application never comes forward). macOS brings YAAM forward and switches to the Space that shows its window. The helper tells that process which chat to open; a notification of an earlier session goes to the YAAM process of the same project. YAAM joins a running helper at startup and whenever it becomes active.
  - When the person turned off "When switching to an application, switch to a Space with open windows for the application" (Mission Control), macOS does not switch: a window still off screen two seconds after the click comes to the Space being shown instead (`keepWindowInView` in `main.js`), so the click always shows YAAM.
  - `--log <file>` makes the helper record every step of a click (whether it was active, the activation handed over, LaunchServices, the application in front 0.8 s later), for diagnosis.
  - If the person turned YAAM's notifications off, Settings says so under the preference with a button that opens System Settings › Notifications. Only when the helper is missing does YAAM fall back to the scripting API (`display notification` via `osascript`, attributed to Script Editor, without a click).
- On Linux without a notification daemon, `Notification.isSupported()` is false and the notification is reported as unsupported without an error.

Chat dismissal uses `chat:clear-notifications` through the trusted main-frame IPC. Delivery and removal are serialized per project/chat so an in-flight delivery cannot reappear after opening. Native handles are retained until dismissal, without discarding the oldest 200. Notification IDs include a random session component to avoid collisions between app instances.

- macOS native delivery uses a project/chat `groupId` and [Electron's `Notification.removeGroup`](https://www.electronjs.org/docs/latest/api/notification#notificationremovegroupgroupid-macos). The helper uses protocol v3 and `remove-chat`, filtering delivered notifications by both project and chat, including legacy notifications and earlier clients. It also cancels notifications awaiting authorization. Its distinct socket lets existing v2 clients continue without being stopped.
- Windows closes retained Electron handles and uses [WinRT notification history](https://learn.microsoft.com/en-us/uwp/api/windows.ui.notifications.toastnotificationhistory) for earlier sessions. A bounded PowerShell process removes only matching tags/groups within YAAM's AppUserModelID; legacy launch metadata is checked by project and chat. Payload values are encoded as data, never shell commands.
- Linux closes each matching libnotify notification through its retained Electron handle. Persistence across app exits depends on the desktop daemon; libnotify has no portable API to enumerate old history after the original process has exited.
- The degraded macOS `osascript` fallback does not expose identifiers or click/removal APIs. Full dismissal requires the native path or the bundled helper.

Failed responses use `errorSummary`: a generic heading is removed, the provider detail comes first, and paths, wildcards and angle brackets stay literal. The normal title/body length limits still apply.

## Tests

`tests/chat-notifications.test.js` covers the decision, text and click rules on the three systems (Windows launch arguments and activation, the macOS helper and its fallbacks); `tests/chat-notification-text.test.js` the texts (last message, request summaries, Markdown to text); `tests/macos-notifier.test.js` the helper client (start, greeting, results, clicks, reconnection, window state); `tests/general-settings-notifications.test.js` the preference and its migration; `tests/settings-general.electron.cjs` the select and the macOS warning in the settings page; `tests/chat-ui.electron.cjs` the reports of the renderer (last message after tool and reasoning blocks, stopped and failed turns, requests); `tests/chat-notifications.electron.cjs` the real main process with a recorded `Notification`: preference, accumulation, clicks that reopen the chat and reveal the requests, localized defaults. `scripts/notifications-live-check.cjs` runs a separate YAAM instance against the real notification system of macOS (see its header): real notifications of responses and requests, their accumulation in Notification Center, the preference with the window focused, minimized and hidden, and clicks that restore the window and open the chat. With `YAAM_LIVE_CHECK_SPACES=1` it guides a check with virtual desktops: the person moves to another desktop and clicks the notification; the check passes only if the system switches back to YAAM's desktop by itself within four seconds, without moving the window.

## MCP di sistema per gli LLM

`YAAM_notifications_sys` espone `send_notification(body)` in ogni chat, per tutti
i provider e modelli. La voce è selezionata e bloccata nel selettore MCP.
Il modello può richiamare l'attenzione dell'utente durante un lavoro o inviare
una notifica espressamente richiesta. Le istruzioni iniettate gli chiedono di
non duplicare gli avvisi automatici di risposta conclusa e richiesta di intervento.

Il titolo viene letto dai metadati della chat dal processo principale: il
modello sceglie soltanto il corpo (testo non vuoto, massimo 2000 caratteri).
Identità e progetto sono associati dalla sessione host. Il MCP usa un bridge
HTTP autenticato su loopback e il trasporto richiesta/risposta già usato dagli
strumenti di gestione; non espone altre operazioni di gestione. I figli nativi
usano il routing autenticato e la notifica apre la chat del genitore.

L'invio passa attraverso `createChatNotifier.notify`, rispettando Sempre,
Solo in secondo piano, Mai e i permessi del sistema. Il risultato riporta
`shown`, `reason` quando l'avviso non appare e `via` quando viene consegnato.
Clic, ripristino, desktop virtuali e accumulo usano il servizio precedente.
Questa estensione richiede il riavvio del processo principale di YAAM.

Test automatici dedicati:

```sh
engine/.venv/bin/python -m unittest tests.test_notification_mcp tests.test_native_mcp_routing
node_modules/.bin/electron tests/notifications-mcp.electron.cjs
node_modules/.bin/electron tests/chat-notifications.electron.cjs
node_modules/.bin/electron tests/kb-system-picker.electron.cjs
```

Test pratico con CLI e modelli reali, istanza YAAM e progetto separati:

```sh
YAAM_NOTIFICATION_PROVIDER=openai YAAM_NOTIFICATION_REAL_OS=1 node_modules/.bin/electron scripts/notifications-mcp-live-check.cjs
YAAM_NOTIFICATION_PROVIDER=qwen YAAM_NOTIFICATION_REAL_OS=1 node_modules/.bin/electron scripts/notifications-mcp-live-check.cjs
YAAM_NOTIFICATION_PROVIDER=antigravity YAAM_NOTIFICATION_REAL_OS=1 node_modules/.bin/electron scripts/notifications-mcp-live-check.cjs
YAAM_NOTIFICATION_PROVIDER=claude YAAM_NOTIFICATION_REAL_OS=1 node_modules/.bin/electron scripts/notifications-mcp-live-check.cjs
```

`YAAM_NOTIFICATION_MODEL` e `YAAM_NOTIFICATION_EFFORT` consentono di scegliere
un modello disponibile. Senza `YAAM_NOTIFICATION_REAL_OS=1` il modello e il
MCP restano reali, ma la consegna nativa viene registrata per verificare anche
il clic senza interagire con il desktop. Non vengono letti o copiati token;
il CLI usa la normale autenticazione installata. Il test salva un resoconto
nella propria directory temporanea e chiude i suoi processi.

La prova del 6 ottobre 2026 ha verificato Codex (`gpt-6.1-sol`, low), Qwen
(`qwen3.7-plus`, default) e Antigravity (`gemini-3.8-flash-high`, high), anche
con consegna tramite l'helper macOS reale. I test con il registratore hanno
verificato il clic per Qwen e Antigravity. Claude è stato tentato con Fable
(crediti richiesti) e Sonnet (limite di sessione fino alle 02:50 Europe/Rome):
la sua verifica pratica era rimasta aperta. Grok è escluso dalle prove pratiche;
la pubblicazione delle sue specifiche MCP è coperta dai test automatici.

Regressione conclusiva: 1458/1458 test JavaScript; suite Python di 2087 test
con un test live opzionale saltato e nessun errore. Il nuovo caso di routing
notifiche dei figli, aggiunto dopo la discovery generale, passa anche nella
suite mirata di 32 test. Il test Electron del selettore passa 9/9; quelli delle
notifiche automatiche e del MCP coprono impostazioni, accumulo e clic.
Le fixture VM del preload sono state aggiornate con `process.platform`, già
richiesto dal preload di produzione; il test del catalogo include il nuovo
server e quello del selettore distingue la normalizzazione dei riferimenti
nel payload dai riferimenti salvati.

### Ripresa della verifica Claude — 16 novembre 2026

Claude (`sonnet`, low) ha superato la prova con modello e MCP reali in
un'istanza YAAM separata: una sola chiamata `send_notification`, titolo e
corpo attesi, risultato riportato correttamente dal modello e apertura della
chat corretta al clic del registratore di notifiche. Il limite di quota
precedente non si è ripresentato.

La prima prova con il sistema operativo reale ha restituito `reason: "denied"`.
Dopo l'abilitazione delle notifiche da parte dell'utente, Claude ha superato
anche la prova reale: `shown: true`, `via: "helper"`. Il test finale verifica
la presenza del titolo e corpo attesi nel Centro Notifiche, richiama il percorso
del clic tramite l'helper, verifica l'apertura della chat corretta e controlla
che la notifica sia stata rimossa dal sistema. La verifica Claude è conclusa.

Sono passati anche 33 test JavaScript mirati, i 32 test Python di notifiche
e routing MCP, e l'integrazione Electron con MCP/HTTP/Python/main/preload
reali (Sempre, Solo in secondo piano, Mai, titolo, accumulo e clic).
Le istanze di prova hanno terminato i propri processi; l'istanza corrente
non è stata fermata. Le verifiche su Windows/Linux reali restano sospese.
I risultati e i percorsi delle evidenze sono in
`docs/evidence/notifications-mcp-live.json`.

### Verifica H, I e L — 16 novembre 2026

Passano 43 test Node mirati, 10 prove Electron con main/preload reali,
5 prove mirate dell'interfaccia, l'integrazione MCP/HTTP/Python e 3 prove
del ciclo di vita dell'helper nativo. Le 11 prove macOS dal vivo comprendono
H (clic su Y rimuove X e Y), I (apertura diretta, anche in Mai e per un client
precedente), conservazione delle altre chat/progetti e delle risposte successive,
L (errore specifico con sintassi tecnica intatta), accumulo, minimizzazione e
ripristino. Il cambio effettivo di Space richiede la modalità guidata separata;
non è stato ripetuto in questa esecuzione.

La suite generale JavaScript esegue 1605 test: 1553 passano e 52 falliscono
in aree estranee alle notifiche. Le fixture di bootstrap mancano di
`protocol.registerSchemesAsPrivileged` o della dipendenza `app-processes`;
altri casi riguardano lo stato della coda del compositore e una traduzione.
La discovery Python termina senza errori: 2212 test eseguiti, di cui 2211
superati e uno opzionale saltato (424,127 secondi). Il comando generale
termina con codice 1 per i fallimenti JavaScript sopra indicati.
Il log completo della sessione è `tmp/notifications-hil-full-tests.log` nella
cartella di questa chat. Le prove reali Windows/Linux restano sospese.
