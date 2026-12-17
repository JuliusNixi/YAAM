# Antigravity: Stop riavviabile e identità MCP

Verifica del 27 settembre 2026, CLI installata `agy 1.2.12`.

Trovate e provate due vie native: Stop cooperativo mediante
`PostInvocation.terminationBehavior="terminate"`, seguito dalla ripresa dello
stesso figlio; identità MCP nella metadata di ogni richiesta `tools/call`,
anche quando padre e figli condividono il processo MCP. La precedente
conclusione «nessuna via disponibile» era troppo ampia.

## Implementazione e integrazione

- `engine/antigravity_stop.py` e `engine/antigravity.py` integrano lo Stop
  cooperativo nelle sessioni AGY normali. Il successo richiede la ricevuta
  nativa `Stop`, `terminationReason=TERMINAL_CUSTOM_HOOK`, `fullyIdle=true`
  e nessun errore. Scrivere la richiesta o emettere l'hook non basta.
- `engine/antigravity_agent_hooks.py` preserva gli hook obbligatori nei figli
  creati da `define_subagent`. La CLI genera `inheritCustomizations: false`
  ma `inheritMcp: true`: un PostToolUse modifica solo il primo flag nella
  definizione privata, preservando prompt, modello, tool e identità. Un
  PreToolUse rifiuta `invoke_subagent` se la riparazione non è riuscita.
  I test controllano anche percorsi estranei e symlink. Sono ammesse solo
  definizioni private verificabili; custom workspace e built-in non ricevono
  più un'esenzione implicita quando manca il file privato.
- `engine/antigravity_mcp.py` implementa router, guard SDK e ammissione
  PreToolUse senza riscrivere gli argomenti. Il file condiviso
  `engine/native_mcp_routing.py` contiene ora le tre deleghe AGY di routing,
  ammissione hook e guard SDK, integrate dal coordinatore. La patch
  [antigravity-routing-integration.patch](antigravity-routing-integration.patch)
  è conservata come riferimento storico: **è già integrata**. Il normale
  percorso engine.chat abilita il nuovo routing, verificato dallo smoke
  completo descritto sotto.
- Il parser riconosce la ricevuta riuscita di `manage_subagents`
  (`kill`/`kill_all`), distinta dallo Stop. Risultati falliti, parziali o
  mancanti non attestano una terminazione. Il registry AGY include ora
  `send_message` accanto al vecchio `send_message_to_agent`, con regressione
  sulla ricevuta e registrazione del messaggio del figlio.

## Stop e ripresa: prova reale

In `.cache/agy-followup-hook-stop-final`, il processo CLI 56782 ha creato
il figlio `ID-01`. Dopo il suo tool MCP,
l'hook usa la vera funzione `native_hook` dell'implementazione. La CLI
produce `TERMINAL_CUSTOM_HOOK` e `fullyIdle=true`. Il padre esegue poi
il vero tool nativo `send_message` indirizzato al medesimo UUID.
Nel transcript del figlio lo step 3 è il nuovo messaggio
`PROBE_CHILD_RESUME`, lo step 4 una nuova risposta del planner.
Processo, identità e transcript rimangono gli stessi, senza CLI sostitutiva.
Uscita 0, 2,617 secondi, 8 richieste al modello locale, nessun processo residuo.

La fixture restituisce `PROBE_CHILD_DONE` anche dopo la ripresa, perché
cercava il marker nel formato sbagliato della history. Il vecchio controllo
sul testo `PROBE_CHILD_RESUMED` resta falso nell'evidenza. Il controllo
corretto usa i due nuovi eventi nativi nello stesso transcript; i log grezzi
non sono stati modificati.

Lo Stop avviene **alla fine dell'invocazione corrente**, quindi non interrompe
istantaneamente una generazione o un tool bloccato. Dopo 25 secondi senza
ricevuta, il controller revoca la richiesta ancora non consumata e restituisce
errore. Se il terminate è stato emesso ma manca l'ack, restituisce
`deliveryUncertain=true`. I figli già inattivi ricevono `alreadyStopped`
senza perdere la risoluzione. Gli environment legacy senza il nuovo hook
mantengono il controller generico e il rifiuto esplicito dello Stop.

Il timeout engine di 25 secondi lascia cinque secondi rispetto al limite
host di 30 secondi. La regressione controlla che prima dei 25 secondi non
venga inventata una ricevuta, alla scadenza arrivi l'errore esplicito e la
richiesta non consumata non possa fermare il figlio in seguito.

## Identità MCP e isolamento: prova reale

La CLI aggiunge nella metadata dell'envelope nativo:

```json
{
  "antigravity.google/conversation_id": "<UUID chiamante>",
  "antigravity.google/parent_conversation_id": "<UUID padre>",
  "progressToken": "<UUID esecuzione>:2"
}
```

Il padre non ha `parent_conversation_id`. Il server legge esclusivamente
`context.request_context.meta` dell'SDK, mai argomenti forniti dal modello.
Il router richiede il padre inizializzato, il figlio già osservato tramite
eventi nativi, il parent esatto e uno scope persistito valido. Rilegge lo
stato di archivio e rifiuta il replay del token per invocazione. Non usa
un registro globale dell'ultimo chiamante né attribuzioni temporali.

In `.cache/agy-followup-routed`, CLI 53187, il padre
`ID-02` crea due figli nativi concorrenti:

| Figlio | Scope restituito |
| --- | --- |
| `ID-03` | `ID-04` |
| `ID-05` | `ID-06` |

Entrambi chiamano lo stesso server con gli stessi argomenti: il router reale
restituisce scope distinti e rifiuta a entrambi la lettura della chat padre.
Uscita 0, 2,576 secondi, 11 richieste modello, nessun processo residuo.
Questa prova CLI usa un dispatcher stdio minimale verso l'autentico router
HTTP; un test separato attraversa anche il vero SDK MCP e il suo context.

I test verificano task separati da padre/fratello, archiviazione, chiamanti
sconosciuti, parent estraneo, metadata assente, identità negli argomenti,
replay e concorrenza. Le primitive A/E/B/D/N passano dallo stesso dispatch
`_child_call` e dai controlli comuni; non è stata eseguita la matrice completa
di tutti gli strumenti A/E/B/D/N con un account modello reale.

## Vie alternative e fonti

- [Hook ufficiali](https://antigravity.google/docs/hooks/): descrivono
  `PostInvocation.terminationBehavior`, `Stop.fullyIdle` e la ragione
  terminale. PreToolUse non documenta un rewrite. Le prove `rewrite` e
  `rewrite-nested` producono realmente errori `unknown field` per
  `updatedInput` e `hookSpecificOutput`; la sessione può terminare con exit 0
  dopo l'errore del tool.
- [Headless](https://antigravity.google/docs/cli/headless/) e
  [CLI reference](https://antigravity.google/docs/cli/reference/): nella prova
  `control`, `control_request` viene rifiutato dopo init, exit 2 e zero
  richieste modello. Non è un interrupt disponibile.
- [Subagenti](https://antigravity.google/docs/subagents?tab=cli): distinguono
  idle riattivabile da killed permanente. `dynamic-final` osserva il vero
  `manage_subagents` e la ricevuta di kill, mai usato dal nuovo Stop.
- [Remote control](https://antigravity.google/docs/remote-control/) descrive
  daemon e tunnel browser, senza API documentata di interrupt del singolo
  figlio headless; nessun daemon è stato avviato.
- [Sidecar](https://antigravity.google/docs/sidecars/) riguarda Antigravity 2.0.
  Il [SDK Python ufficiale](https://github.com/google-antigravity/antigravity-sdk-python/blob/main/google/antigravity/connections/local/local_connection.py)
  invia `halt_request` sulla propria connessione WebSocket: non è un attach
  verificato ai figli della CLI esistente.
- Il binario pubblico 1.2.12 del manifest dell'installer ufficiale è stato
  verificato con SHA512. Contiene simboli interni `CancelConversation` e
  `CancelExecution`: la presenza dei simboli non costituisce una API
  supportata. Nessun endpoint privato è stato chiamato. La lettura diretta
  del binario installato fuori dal progetto era stata negata dall'hook;
  il diniego è stato rispettato, usando solo la distribuzione pubblica.

## Riproduzione, verifiche e limiti

`scripts/probe_antigravity_native.py` usa la CLI installata, endpoint Gemini
locale deterministico e MCP temporaneo, con HOME/TMPDIR/workspace separati
nella nuova directory `--output`, ambiente filtrato e chiave fittizia.
Scenari finali: `hook-stop`, `dynamic-hooks --route`, `dynamic-kill`.
Il comando attende CLI e reader e pulisce soltanto il proprio gruppo di
processi. Nessuna configurazione o credenziale utente è stata letta;
nessuna istanza YAAM corrente è stata fermata o alterata.

Il modello locale determina i tool; processi, figli, tool nativi, messaggi,
hook, envelope MCP e filesystem della CLI sono reali. Non è una prova con
account remoto o del pulsante UI dell'istanza utente. Le prime fixture
fallite restano conservate: custom MCP senza tool callable e PostToolUse
con output errato, poi corretto a `{}`, non sostengono le conclusioni.

Verifiche completate:

- 121 test delle suite AGY, inclusi Stop/hook/routing, connection,
  permissions, retry, slash e usage: OK in 60,156 secondi.
- 26 test mirati dopo il gate sull'invocazione: OK in 1,940 secondi.
- 53 test dopo il fallback legacy: `test_background_subagents`,
  `test_background_tasks`, `test_conversation_language`,
  `test_native_task_lifetime`, `test_antigravity_cooperative_stop`,
  `test_antigravity_agent_hooks`, `test_antigravity_mcp`,
  `test_antigravity_native_stop`: OK in 14,013 secondi.
- `git apply --check` della patch comune: riuscito.

`antigravity-followup-evidence.json` (locale)
contiene ricevuta nativa, audit ripresa, ID, report processi e SHA256 dei log
finali. I profili sono sotto `.cache/agy-followup-*`. Tutti i processi e test
avviati da questo sottocompito sono terminati.

## Integrazione finale attraverso engine.chat e LiveChatSession

Lo smoke `.cache/agy-engine-final-5` usa `scripts/probe_antigravity_engine.py`:
il processo engine legge gli envelope host reali su stdin e crea una vera
LiveChatSession, i server MCP YAAM effettivi e la CLI installata. Soltanto
il modello è un endpoint loopback deterministico. Gli observer registrano
eventi/risultati originali; non sostituiscono controller, routing o hook.

Un solo processo nativo, PID 81018, padre
`ID-07`, due figli:
`ID-08` e
`ID-09`. I figli nativi sono creati senza
override del modello/effort; tutti gli hook osservano `gemini-3.1-pro-low`.

La prova completa conferma:

- Entrambi leggono il proprio scope, creano, elencano e completano un task
  attraverso il vero MCP `YAAM_task_chat_sys`. Gli stati canonici
  `native-tasks.json` sono distinti; il task del padre è invariato.
- Per ciascun figlio, le letture della chat padre e della chat fratello
  arrivano al guard MCP e vengono rifiutate. I tentativi di usare il
  controllo riservato al padre `read_subagent` sono respinti dall'hook.
- Il padre chiama realmente `read_subagent` e `resolve_subagent` per
  entrambi, con metadata della radice senza parent ID. Le letture restituiscono
  i transcript effettivi; la CLI salva gli output voluminosi nei propri
  artefatti (8.148 e 7.590 byte), fornendone i percorsi al modello. Entrambe
  le risoluzioni producono ricevute native e stato host completed.
- L'envelope host `subagent_control`/stop raggiunge il controller e riceve
  `accepted=true`, `cooperative=true`, `boundary=postInvocation` in 1,051 s.
  La ricevuta lifecycle del figlio indica davvero `TERMINAL_CUSTOM_HOOK`,
  `fullyIdle=true`, nessun errore.
- L'envelope host message produce il vero tool nativo `send_message` del
  padre al medesimo figlio; il controllo host conferma la consegna. Nello
  stesso transcript UUID, lo step 17 contiene il nuovo SYSTEM_MESSAGE e
  lo step 18 la nuova risposta `ENGINE_AGY_RESUMED_SAME_UUID`. Nessun figlio
  o processo sostitutivo, nessun kill usato come Stop.

`scripts/audit_antigravity_engine.py` rilegge l'evidenza senza ripetere le
chiamate; **22 controlli superati**, inclusi identità, dinieghi, ricevute,
stati task, risoluzioni e assenza dei gruppi processo. Audit e hash sono in
`antigravity-engine-evidence.json` (locale).
Il processo nativo esce 0, il motore esce 0 e stderr è vuoto.

La prova completa ha individuato e corretto un bug non coperto dal probe
diretto: il gate PreToolUse degli agenti restituiva `{}` dopo una validazione
riuscita, interpretato come diniego dalla CLI. Ora emette esplicitamente
`{"decision":"allow"}`; la regressione esegue anche il comando hook reale.
Il profilo privato usa il percorso ordinario di produzione, senza wrapper
MCP di fixture. A/B/D/N sono quindi verificati anche nel percorso engine;
resta il limite dichiarato del modello locale e dell'assenza di una prova UI
sull'istanza utente, non una mancanza di integrazione del trasporto.

Regressione finale dopo integrazione, alias, timeout e correzione gate:
**101 test superati in 19,830 secondi**, comprendenti le quattro suite AGY
dedicate, controlli nativi, routing comune, background, lingua e lifetime.
Gli smoke precedenti sono conservati come prove fallite: errore observer,
override `Model=inherit` correttamente respinto dalla policy, e marker resume
della fixture cercato nel campo sbagliato. Nessuno è usato come prova finale.
Tutti i processi avviati dai cinque smoke sono conclusi; l'istanza utente
non è stata fermata né alterata.

## Revisione finale del gate delle definizioni

La validazione non salta più i tipi senza definizione privata: restituisce
un diniego esplicito e indica `define_subagent` come percorso verificato.
Anche `self` e `research` sono rifiutati: le prove precedenti non attestano
la configurazione effettiva del built-in in presenza di personalizzazioni
o omonimi. Una copia privata con lo stesso nome non basta a dimostrarla.
I tipi dinamici con nome distinto mantengono il percorso già provato.

Il gate rilegge ogni definizione a ogni invocazione e verifica tutti i
componenti del percorso privato. Rifiuta symlink, anche spezzati o interni
alla stessa directory, hard link, assenza del file, tipo non regolare,
UUID directory invalido e nome nel frontmatter diverso dal TypeName.
Una definizione omonima nei percorsi agenti workspace/profilo viene rifiutata
come ambigua, senza presumere quale precedenza userà la CLI.

Il frontmatter accettato è il formato generato osservato: un solo flag
booleano canonico `inheritCustomizations: true`. Flag duplicati, chiavi
quoted/merge YAML, campi hook non verificati e flag inseriti solo nel prompt
non possono attestare l'ereditarietà. I formati nuovi o ambigui sono negati
esplicitamente. Una ridefinizione che ripristina false deve attraversare
di nuovo la riparazione PostToolUse; nessuna validazione precedente è cached.
La riparazione scrive un file temporaneo casuale creato esclusivamente e
lo sostituisce atomicamente, evitando il precedente nome di staging
prevedibile che poteva essere un symlink.

Regressioni mirate: **36 test superati** nelle suite AGY hooks, Stop
cooperativo, MCP e native Stop. Verificata inoltre in directory temporanea
la riparazione e validazione del template esatto prodotto dallo smoke
nativo finale, preservandone integralmente il contenuto. Non sono stati
avviati altri figli o nuove CLI; i processi di test sono terminati.

*Session identifiers in these testing notes have been replaced with local labels.*
