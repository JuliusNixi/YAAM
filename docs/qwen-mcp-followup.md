# Qwen: identità e isolamento MCP nativi

Verifica del 27 settembre 2026 su Qwen Code **0.24.1**. Il router di produzione
supporta gli MCP di sistema di padre e figli in `default`, `auto-edit`, `auto`,
`yolo` e `plan`, mantenendo la modalità nativa scelta. Usa il rewrite ufficiale
`PermissionRequest` quando disponibile e un challenge autenticato di
`PreToolUse` quando l'approvazione nativa salta quel callback. Finché la
sessione non ha alcun figlio nativo, il padre non riceve challenge (vedi
[Padre senza figli](#padre-senza-figli-nessun-challenge)). Non modifica
la CLI e non amplia le autorizzazioni degli strumenti ordinari.

Il reset del padre rimane disponibile soltanto **prima di qualsiasi figlio**:
`/clear` distrugge il registro nativo dei figli. Il reset dei figli non è
supportato; queste limitazioni del contesto restano separate dal routing MCP.

## Due percorsi dello stesso router

In `default`, `auto-edit` e `auto`, la configurazione privata applica
`permissions.ask` ai soli MCP YAAM. `PermissionRequest` contiene il vero
`agent_id`; l'hook verifica snapshot e confini e inserisce un ticket monouso
con `hookSpecificOutput.decision.updatedInput`. `PreToolUse` lo verifica
tramite `/validate`; il guard MCP lo riscatta tramite `/redeem`.

Non si presume che ogni chiamata attraversi `PermissionRequest`: lo scheduler
può approvare prima tramite allowlist o altri rami nativi. Una chiamata
priva di ticket, giunta al vero `PreToolUse`, segue invece questo protocollo:

1. Il router controlla identità nativa, sessione, scope, grant, archivio e
   lock del checkpoint. Firma `yq1.<nonce>.<HMAC>`, legato anche a modalità,
   server, strumento e digest degli argomenti. L'hook **nega** la prima
   chiamata e restituisce al chiamante il valore opaco con una breve istruzione
   di riprovare la stessa operazione. La chiamata non viene eseguita.
2. Il modello trasporta il valore nel campo riservato `_yaam_challenge_ticket`.
   Il campo non permette di scegliere l'identità e non compare nello schema
   degli strumenti. Un nuovo `PreToolUse` deve autenticare lo stesso chiamante,
   la stessa sessione, modalità e operazione, e rivalutare i confini correnti.
   Solo allora il capability diventa riscattabile. L'hook non forza `allow`
   e non riapprova operazioni negate dalla policy nativa.
3. Il guard rimuove il campo prima della validazione degli argomenti MCP e
   riscatta il capability una sola volta. Il router ricontrolla scope, grant,
   archivio e checkpoint prima dell'operazione. Il padre mantiene i propri
   strumenti; il figlio usa il proprio snapshot persistito.

Le credenziali di hook e MCP sono diverse: il server non può emettere o
validare challenge; un challenge non ancora validato non può essere
riscattato neppure con la credenziale MCP corretta. Firma, scadenza, replay,
scambio tra figli, identità del padre e argomenti modificati sono controllati.
Non si usano ordine delle chiamate, nomi task, ID dichiarati dal modello o
correlazioni per argomenti per selezionare il chiamante.

Un retry può attraversare `PermissionRequest` anche se la prima chiamata lo
aveva saltato. In quel caso il callback conserva il challenge dopo averlo
verificato, senza armarlo o sostituirlo con un ticket precedente. La successiva
validazione resta obbligatoria. I ticket vecchi e i challenge hanno domini
separati e non sono intercambiabili. La modalità osservata del figlio può
differire da quella del padre per derivazione nativa (`default` → `auto-edit`);
un singolo challenge rimane legato alla propria modalità.

Gli obblighi di retry sono registrati separatamente dai capability in
scadenza, con lo stesso limite massimo delle chiamate pendenti. Se A non
ripete la chiamata, passano 601 secondi e B emette un nuovo challenge, la
pulizia del token scaduto di A **non** permette un falso `completed`.
Il terminale nativo di A diventa un errore esplicito. Un retry riuscito non
marca il figlio fallito. Gli obblighi sono rimossi dopo autenticazione
riuscita oppure al terminale del chiamante corretto, mai per attività di
un fratello. Capability e campo riservato sono nascosti dalla visualizzazione;
gli altri errori rimangono visibili.

Il preflight `agent` conserva il diniego prima dello spawn se il trasporto
challenge non è configurato. Quando è disponibile, supporta anche cambi di
modalità nativi. Contesti legacy senza isolamento mantengono il contratto
precedente. Nessuna modalità è tradotta in una diversa modalità CLI.

File principali: `engine/native_mcp_routing.py`, `engine/qwen.py`,
`engine/qwen_mcp_hook.py`, `engine/stream.py`; guard installati negli MCP YAAM.

## Retry ripetuti e messaggi visibili

Correzione del 28 settembre 2026. Un modello può ripetere la chiamata negata
**senza** il campo riservato, ricevere un secondo challenge per la stessa
operazione e riuscire poi con l'ultimo. L'obbligo del primo restava aperto:
il turno, pur completato, finiva con «Qwen did not complete the required MCP
authentication retry». Ora il riscatto riuscito salda gli obblighi dello
stesso chiamante, chat e digest esatto, anche se scaduti, e revoca i loro
capability non ancora validati: un diniego superato non può rieseguire la
stessa operazione. Un duplicato già validato prosegue. Operazioni diverse
restano obblighi distinti e un challenge davvero abbandonato resta un
fallimento esplicito. Il diniego spiega inoltre che il campo è volutamente
assente dallo schema.

In ACP Qwen invia ogni diniego di `PreToolUse` due volte: come messaggio
`✗ **PreToolUse blocked**: …` e come risultato fallito dello strumento, che è
ciò che riceve il modello. YAAM scarta il primo soltanto se nomina una
chiamata annunciata e non conclusa. Le trascrizioni già salvate sono ripulite
in visualizzazione (`engine/transcript.py`), senza riscrivere la cronologia.
Nella sezione strumenti il risultato di un challenge appare come
«Autenticazione YAAM · <strumento>» con una spiegazione localizzata, non come
errore. Un'operazione non eseguita produce una chiave localizzata con il nome
dello strumento, senza copia inglese nella risposta o nei dettagli; per i
figli lo stesso testo è riassunto nella lingua dell'interfaccia.

La sonda `scripts/probe_qwen_auth_feedback.py --scenario duplicate|retry|no-retry`
riproduce i tre casi con engine reale, CLI Qwen 0.24.1 in ACP e modello su
loopback. Prima della correzione `duplicate` terminava con errore e l'host
riceveva i dinieghi come testo; ora termina con successo e l'host non li
riceve. Le sonde `probe_qwen_challenge_engine.py` in `yolo`, `plan`, `auto`,
`default` con scorciatoia nativa e senza retry restano verdi. Dopo la
correzione successiva quella sonda non ha figli, quindi non incontra più
challenge: anche `no-retry` crea il task.

## Padre senza figli: nessun challenge

Correzione della sera del 28 settembre 2026. In una chat Qwen `yolo` con
glm-5.2, senza alcun subagente, ogni strumento YAAM del padre (`create_task`,
`show_html`, `show_file`) riceveva un challenge. Il modello lo riteneva
impossibile da soddisfare («non posso aggiungere un parametro assente dallo
schema»), ripeteva la chiamata senza ticket e rinunciava. Il quiz richiesto
non veniva mostrato e il turno finiva con «Chiamata non eseguita».

Finché nessun figlio nativo è stato osservato, il padre è l'unico chiamante
possibile e il challenge non prova nulla. Il vero `PreToolUse` del padre
lascia allora un **pass monouso**, legato a server, strumento e digest degli
argomenti e con la stessa scadenza dei ticket, e lascia proseguire la
chiamata. Il guard MCP la riscatta senza ticket; il router ricontrolla
sessione nativa, scope, grant e lock come per un challenge. Non si seleziona
un chiamante per argomenti: senza figli ne esiste uno solo, e il pass esiste
soltanto se l'hook fidato ha valutato quell'esatta chiamata del padre.

Il percorso si chiude per sempre, revocando i pass non riscattati, appena:

1. il padre usa `agent`/`task` o `send_message`: l'hook chiama `/observe`
   prima che il figlio parta o riprenda;
2. un `PreToolUse` o `PermissionRequest` porta l'identità di un figlio,
   anche sconosciuto o rifiutato;
3. lo stream riporta un evento di un figlio (`parent_tool_use_id`,
   `task_started` con `subagent_type`).

Da quel momento vale il protocollo challenge descritto sopra, per figli e
padre, con scambi, replay e riscatti anticipati negati come prima.

Nei lanci Qwen che possono sfidare una chiamata, i server MCP di YAAM elencano
`_yaam_challenge_ticket` come argomento opzionale di ogni strumento. La
descrizione non contiene il marcatore del diniego. Un valore vuoto non è un
ticket. Il diniego chiede di ripetere la chiamata aggiungendo quell'argomento.

Prove, con engine reale, `LiveChatSession`, CLI Qwen 0.24.1 in ACP e modello
su loopback: `scripts/probe_qwen_show_html.py` chiede un quiz con `show_html`
e non ripete mai una chiamata sfidata. Prima della correzione `show_html` non
veniva eseguito e il turno terminava con codice 1; ora la pagina è
pubblicata, senza challenge, con codice 0. `probe_qwen_challenge_engine.py` resta verde in `yolo`, `plan`,
`default`, `auto-edit`, `auto` e con scorciatoia nativa (`default`, `auto`).
Il suo log mostra la prima `list_tasks` del padre eseguita con un pass e le
chiamate successive ai figli sfidate. Con `--no-retry` il padre esegue le
chiamate precedenti ai figli; poi ogni chiamata sfidata e non ripetuta resta
ineseguita, i figli falliscono e il turno termina con errore esplicito.
Test mirati: `tests.test_qwen_mcp_challenge` (26, di cui 7 nuovi).

## Prove complete eseguite

Il report di produzione (file locale `evidence/qwen-challenge-production.json`) conserva
risultati, PID, uscite, conteggi e hash; non pubblica capability o credenziali
in chiaro. Tutti gli smoke usano **engine.chat + LiveChatSession + CLI Qwen
installata + server MCP YAAM reali**, con account, home, conversazioni e
modello HTTP sintetici su loopback. Non leggono l'istanza o le chat correnti.

| Caso | Esito osservato |
| --- | --- |
| `yolo` | 17 challenge validati/riscattati; due figli concorrenti, task propri completati, task padre invariati; letture padre/fratello negate; padre legge e risolve entrambi; tre messaggi autorizzati |
| `plan` | 14 challenge validati/riscattati; stessi task e isolamento; una `write_file` ordinaria negata **nativamente da plan**, file assente, modalità invariata; ulteriore smoke con tre messaggi esterni autorizzati negati nativamente prima del router |
| `default`, `auto-edit`, `auto` | 17 riscatti riusciti ciascuno, percorso `PermissionRequest` conservato senza challenge, due figli risolti e tre messaggi autorizzati |
| Shortcut nativo, `default` e `auto` | In ogni run, otto challenge sui task e gli altri MCP ancora attraverso `PermissionRequest`; padre e figli completati senza nuove conferme MCP |
| Modello senza retry, `yolo` | Engine terminale **1**, zero riscatti e zero figli; errore esplicito, operazione non eseguita |

Gli smoke challenge positivi includono due scambi tra figli negati, due replay
negati e due tentativi HTTP di riscatto prima della validazione negati. Il
modello avversario riceve deliberatamente il challenge del fratello solo per
provare il diniego; l'autorità deriva sempre dal nuovo hook nativo.

La fixture shortcut rimuove **soltanto nel test** la regola `ask` generata per
`YAAM_task_chat_sys`, lasciando l'allowlist nativa di sistema già esistente e
le altre regole. Il vero scheduler salta `PermissionRequest` sui task; il
router di produzione effettua challenge e retry. Non è una prova del
classifier remoto AUTO: la suite non attribuisce a quel ramo il risultato.
Il passaggio successivo di un retry da `PermissionRequest` è provato anche
con hook reali come sottoprocessi, senza attivazione anticipata.

**134 test mirati passati**: router e adattatore, hook reali, schema MCP,
concorrenza, grant revocati, archiviazione, checkpoint, cambio sessione,
scadenza con obblighi persistenti, fallback e conservazione degli errori.
Le cinque modalità positive e le due varianti shortcut finiscono con engine
**0**. Il teardown corrente di `JSONLineProcess` termina Qwen con **-9**:
non viene presentato come uscita nativa 0. Tutti i processi creati sono stati
attesi, gruppi di processo vuoti e thread HTTP raggiunti. I due collector
preliminari falliti rimangono distinti nel report e sono stati ripetuti.

```sh
engine/.venv/bin/python -m unittest \
  tests.test_qwen_mcp_challenge tests.test_qwen_native_mcp \
  tests.test_native_mcp_display tests.test_native_mcp_routing tests.test_qwen \
  tests.test_qwen_context_control tests.test_native_context_control \
  tests.test_mcp_selection tests.test_qwen_connection tests.test_qwen_slash

engine/.venv/bin/python scripts/probe_qwen_challenge_engine.py \
  --output /percorso/nuovo/isolato --mode yolo
engine/.venv/bin/python scripts/probe_qwen_challenge_engine.py \
  --output /percorso/nuovo/isolato --mode plan
engine/.venv/bin/python scripts/probe_qwen_challenge_engine.py \
  --output /percorso/nuovo/isolato --mode default --native-allow-shortcut
engine/.venv/bin/python scripts/probe_qwen_challenge_engine.py \
  --output /percorso/nuovo/isolato --mode yolo --no-retry
```

## Permessi e limiti reali

**Plan:** gli MCP di sistema passano dall'allowlist preesistente di
`mcp_inject.py`; non viene introdotta un'allowlist di terze parti. Gli strumenti
file/shell conservano i divieti nativi. `YAAM_chat_messages` non appartiene a
quell'allowlist e questa integrazione non lo aggiunge. Lo smoke aggiuntivo
`.tmp-qwen-challenge-production-plan-messages-1` tenta il messaggio verso
`@external` dal padre e da entrambi i figli; il grant è presente nel payload
del padre e nei due snapshot dei figli. Qwen nega tutte e tre le chiamate:

> Tool blocked by plan mode: "mcp__YAAM_chat_messages__send_chat_message" is not a read-only tool.

L'errore integrale è conservato in `planExternalMessages.results` del report.
Sono osservati **zero ingressi nel router**, **zero consegne** e nessuna
conferma MCP aggiuntiva. Anche i task, la risoluzione dei figli, i dinieghi
tra conversazioni e la scrittura vietata passano: **22 verifiche**, engine 0,
CLI PID **25727** terminata con il consueto teardown -9, thread conclusi e
gruppo vuoto. I sorgenti di produzione e l'allowlist non sono cambiati.
È il diniego della modalità nativa per un'azione esterna, non un difetto di
identità del chiamante.

Negli altri quattro modi la prova usa
un destinatario locale sintetico: padre e due figli consegnano tre messaggi
verso il contatto `@external`; quattro tentativi verso padre o contatto non
autorizzato non vengono consegnati. La sorgente child è derivata dal router.

**Modello remoto:** il loopback prova protocollo, isolamento ed esecuzione
reali, ma non misura quanto spesso un modello remoto segua il retry. Se non
lo segue, la chiamata resta ineseguita e il terminale non dichiara successo.
Non sono state provate UI Electron o persistenza del bridge di messaggistica.

**Contesto:** resta il limite verificato di `/clear` sul registry figli,
descritto sotto. Nessuna nuova CLI sostituisce il processo o imita un figlio.

## Evidenza del provider

Sorgente ufficiale al commit `e443e2d2384e3ba61d783bd96a265082298f4fe8`
(tag `v0.24.1`):

- [`toolHookTriggers.ts`](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/core/src/core/toolHookTriggers.ts): `PreToolUse` non applica `updatedInput`; `PermissionRequest` lo espone.
- [`coreToolScheduler.ts`](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/core/src/core/coreToolScheduler.ts): l'allow nativo e AUTO possono schedulare prima di `PermissionRequest`; il suo rewrite è applicato prima del successivo `PreToolUse`.
- [`autoMode.ts`](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/core/src/permissions/autoMode.ts): `pmForcedAsk` produce fallback prima del classifier; le normali prove con regole YAAM non attestano il ramo di approvazione L5.
- [`hookEventHandler.ts`](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/core/src/hooks/hookEventHandler.ts): l'identità dell'hook viene da `getCurrentAgentId`.
- [`permissionFlow.ts`](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/core/src/core/permissionFlow.ts): `yolo` evita la conferma; `plan` conserva il blocco ordinario e l'eccezione nativa per conferme `info` come `agent`.

SDK callback e MCP SDK non aggiungono un'identità autenticata per ogni figlio;
non sono stati usati come sostituti del protocollo. La precedente
[sonda di fattibilità YOLO](qwen-yolo-challenge-probe.md) resta evidenza
storica distinta dall'integrazione di produzione qui verificata.

## Reset nativo del contesto: protocollo verificato

Lo stesso report (file locale `evidence/qwen-clear-permissions-probe.json`) contiene una
prova positiva del reset **del padre**, con la CLI installata e un modello
scriptato su loopback:

1. Il primo turno inserisce il marcatore sintetico `PARENT_MEMORY_BEFORE_CLEAR`.
2. Sul medesimo stdin/processo viene inviato un normale messaggio `user` con
   `message.content: "/clear"` e `parent_tool_use_id: null`.
3. Qwen restituisce un `result` di successo senza fare richieste al modello:
   `duration_api_ms: 0`, `num_turns: 0`. Il `session_id` **cambia**.
4. Viene inviato `EXACT_SUMMARY_AFTER_CLEAR` come successivo messaggio `user`.
   La richiesta reale al modello contiene questo testo ed esclude il vecchio
   marcatore. Il PID resta lo stesso per tutta la prova.

L'envelope da usare, sul processo già avviato, è quello ordinario:

```json
{
  "type": "user",
  "session_id": "sessione-corrente",
  "parent_tool_use_id": null,
  "message": {"role": "user", "content": "/clear"}
}
```

Occorre attendere il `result`, prendere il nuovo `session_id` emesso da Qwen
e usarlo per il turno successivo. Non è una RPC `clear`, non preserva
l'identità della sessione nativa. È ora collegato a
`native_context_control.py` tramite `qwen_context_control.py`. Il sorgente
[`clearCommand.ts`](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/cli/src/ui/commands/clearCommand.ts)
chiama `startNewSession()` e `resetChat()`, blocca la pulizia se esiste lavoro
in background ancora attivo e reimposta lo stato dei task alla sostituzione
di sessione. La prova positiva precede la creazione del figlio: non attesta
la conservazione di un albero di figli esistente; la verifica finale sotto
dimostra anzi la perdita del registro. È stato osservato anche
che `prompt_id` degli hook continua ad avere il vecchio prefisso di sessione;
non deve essere usato per ricavare la nuova identità.

**`/rewind` del padre:** il processo reale risponde con errore nativo
`The command "/rewind" is not supported in this mode.` Il
[`rewindCommand.ts`](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/cli/src/ui/commands/rewindCommand.ts)
lo dichiara infatti solo `interactive`.

**Figli:** sullo stesso processo viene creato un figlio reale con il marcatore
`CHILD_MEMORY_BEFORE_CLEAR`; dopo la sua conclusione viene continuato tramite
il tool nativo `send_message` prima con `/clear`, poi con `/rewind`.
Entrambi raggiungono il modello del figlio come normale testo utente;
il vecchio marcatore rimane nella sua richiesta. Non azzerano né riavvolgono
il contesto. Il `task_id` resta quello nativo del figlio. Non è stato trovato
un comando host di reset indirizzabile al figlio nel protocollo pubblico
`stream-json`.

Riproduzione:

```sh
engine/.venv/bin/python scripts/probe_qwen_clear_and_permissions.py \
  --output /percorso/nuovo/isolato
```

**9 verifiche passate**, CLI terminata naturalmente dopo EOF con codice
**0**, thread chiusi e gruppo di processo vuoto. Il primo collector attendeva
una notifica già consumata: l'errore è registrato nel report e la sonda è stata
corretta e ripetuta. Questa prima sonda precedeva l'integrazione del controller
e l'estensione dei messaggi descritta sotto.

## Integrazione finale del reset del padre

`qwen_context_control.py` invia `/clear` sul processo esistente e pretende
una ricevuta nativa di successo con nuovo `session_id`, testo nativo esatto,
zero turni e zero millisecondi API. Soltanto allora il callback privato
dell'adattatore aggiorna il proprio ID e il binding host tramite un confronto
con l'ID precedente. Eventi di figli o risultati tardivi non aggiornano il
padre. Il vecchio `prompt_id` non è mai usato come identità.

Il primo record del nuovo file privato `chats/<nuovo-id>.jsonl` deve essere
un messaggio `real_user`, senza `parentUuid`, con lo stesso ID, cwd e testo
integrale del checkpoint. Un file preesistente, link simbolico, record
alterato o assente non prova la persistenza. Dopo tale verifica l'host
interrompe il turno interno e attende il risultato terminale della medesima
sessione. La cancellazione nativa `Operation cancelled.` vale come termine
del checkpoint solo se il nostro interrupt è stato confermato; altri errori
mantengono la barriera di recupero. `contextReplaced` precede lo sblocco:
il blocco `/root` rimane fino al commit host; abort, timeout e duplicati non
sbloccano la transazione. Hook e richieste SDK negano gli strumenti interni.

**Limite provato del provider:** nella sonda reale
`.tmp-qwen-parent-clear-child`, un figlio nativo già terminato esiste prima
del secondo `/clear`. La pulizia riesce ma `send_message` sullo stesso ID
restituisce `Task not found: general-purpose-call_5`; il figlio non riparte.
Il [sorgente ufficiale](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/cli/src/ui/commands/clearCommand.ts)
esegue `resetBackgroundStateForSessionSwitch`. Perciò l'adattatore rifiuta
preventivamente il reset se il registry host contiene qualsiasi figlio,
anche completato, risolto o archiviato. Non dichiara di preservare un albero
che Qwen distruggerebbe e non crea nuove CLI per recuperarlo.

Lo smoke completo `engine.chat` + `LiveChatSession` + CLI reale esegue due
checkpoint consecutivi, verifica che prima sparisca il contesto originale e
poi anche il primo checkpoint, verifica il blocco fino al commit e rifiuta
una transazione duplicata. Crea poi un figlio, prova il diniego preventivo
di un terzo reset, riprende il medesimo ID nativo e osserva la memoria
originale del figlio. Tutto avviene su un unico PID Qwen. La variante
`--tool-race` ritarda l'interrupt, lasciando al tool di scrittura il tempo
di raggiungere l'hook che lo nega, senza creare il file.

```sh
engine/.venv/bin/python scripts/probe_qwen_context_engine.py \
  --output /percorso/nuovo/isolato --mode auto-edit --tool-race
engine/.venv/bin/python scripts/probe_qwen_clear_and_permissions.py \
  --output /percorso/nuovo/isolato --parent-clear-with-child
engine/.venv/bin/python scripts/smoke_qwen_native_mcp.py \
  --output /percorso/nuovo/isolato --mode default --messages
```

La prova messaggi usa gli MCP reali e un destinatario HTTP locale sintetico:
tre consegne autorizzate (padre, figlio A, figlio B), sorgenti child derivate
dagli snapshot autenticati, quattro tentativi verso padre/contatto non
autorizzato negati prima della consegna, nessuna conferma aggiuntiva del
servizio di sistema. Non contatta chat reali né pretende di verificare UI o
persistenza del bridge Electron.

Report finali, esiti negativi dei collector, hash e terminazione processi:
`evidence/qwen-context-and-messages.json` (locale).
La precedente batteria di reset e messaggi aveva superato **140 test mirati**.
Il preflight di allora negava `yolo`/`plan`: quelle prove restano evidenza
storica, superata per il trasporto MCP dall'integrazione challenge descritta
sopra. Il limite `/clear` con figli rimane attivo e non è stato aggirato.
Le prove engine conservano codice terminale 0 dell'engine e teardown nativo
-9; la sonda CLI diretta termina con EOF e codice 0. Nessun processo creato
resta in background.
