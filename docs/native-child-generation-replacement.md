# Compattazione dei figli mediante ricambio nativo

Verifica locale: 28 settembre 2026. Questo documento riguarda Claude Code,
Qwen Code, Grok e Antigravity con il processo padre vivo o inattivo, e il
checkpoint differito dei figli Codex v1. Non riguarda il checkpoint del padre.

## Risultato e significato

È implementato un percorso di produzione che sostituisce **l'esecuzione nativa
del solo figlio** con una nuova esecuzione dello stesso provider, modello,
effort e tipo verificato. Conserva record logico YAAM, cartella, snapshot delle
autorizzazioni, titolo e storico. Cambia l'identificatore nativo del figlio.
Il precedente contesto non viene ripreso: i suoi identificatori vengono
ritirati dal gate host, anche quando il modello padre prova a usarli direttamente.

Non esiste un setter pubblico host del contesto di questi figli. Il processo
padre riceve quindi un turno automatico di controllo e il suo **modello** deve
chiamare la primitiva nativa di creazione con gli argomenti esatti. Una conferma
testuale del modello non vale come ricevuta. Il padre mantiene la sua memoria
e lo stesso PID; il percorso non avvia CLI sostitutive.

| Provider verificato | Primitiva | Identità e terminale osservati |
| --- | --- | --- |
| Claude Code 2.1.283 | `Agent` | ID agente e lifecycle `task_notification` |
| Qwen Code 0.24.1 | `agent` | task ID nativo, lifecycle e ricevute ACP |
| Grok 1.0.41, build 4220f3b224a6 | `spawn_subagent` | UUID e `subagent_finished` |
| Antigravity 1.2.12 | `invoke_subagent` | UUID e Stop nativo `fullyIdle`, oppure terminale nativo esplicito |

Claude/Qwen/Grok sono provati con `general-purpose`; Antigravity con una
definizione privata creata tramite `define_subagent`, con hook ereditati.
I tipi che implicano fork o configurazioni non verificate vengono rifiutati.

## Transazione

1. Il figlio precedente deve essere fermo. In Antigravity un errore di tool
   non basta: occorre una ricevuta terminale nativa. Provider, modello ed
   effort devono ancora coincidere con lo snapshot del figlio.
2. L'host salva un journal privato `native-child-generations.json`, acquisisce
   la barriera di contesto e accoda il controllo tramite
   `queue_context_followup(item, token)`. La coda ordinaria resta sospesa.
3. PreToolUse permette solamente la singola creazione con prompt, tipo,
   descrizione con nonce e opzioni esatte. Il prompt contiene il riassunto
   YAAM e il contesto operativo costruito dallo snapshot originale del figlio.
   I tool del nuovo figlio sono negati fino al commit.
4. Il nuovo figlio resta un record interno nascosto. L'host osserva identità
   nativa distinta, checkpoint autorizzato, terminale del figlio e fine del
   turno del padre. Ricontrolla lo hash dello snapshot prima di preparare.
5. L'host risponde `contextReplaced` con `contextToken`, `threadId` nuovo,
   `previousThreadId` e `logicalAgentId`. La UI può persistere il proprio
   riassunto. `release(contextToken)` salva record e indice, attiva il journal
   e trasferisce gli alias sullo stesso oggetto logico. Solo dopo sblocca le
   notifiche e i messaggi utente trattenuti.

Il file `native-checkpoint-<hash-token>.json` conserva input e risposta iniziale
come evidenza del checkpoint. Quella risposta non diventa risultato del task,
non risolve il figlio e non sostituisce lo storico. La cartella della sottochat
resta quella originale. La consegna seguente usa il nuovo identificatore nativo.
Grok può poi creare nuovi run tramite `resume_from`: restano nella generazione
attiva e aggiornano la sua identità, senza riattivare generazioni precedenti.

Qwen assegna al PreToolUse un ID diverso dal `call_*` esposto da ACP: il journal
registra entrambi, e nonce, input esatto e singola creazione autorizzata
correlano il lifecycle. Antigravity omette completamente l'ID nel PreToolUse:
qui il gate è strettamente monouso; una seconda chiamata, anche identica, viene
negata. Non si inventa una ricevuta nativa mancante.

Le scritture del journal sono atomiche; letture tramite symlink, hardlink,
file non regolari o schema non valido sono rifiutate. Il journal e i temporanei
atomici sono metadati host non leggibili/scrivibili dai modelli, anche con
grant ampie. Un controllo padre concorrente e un checkpoint figlio non possono
possedere simultaneamente la barriera.

## Errori, timeout e riavvio

La deadline interna è 165 secondi, inferiore ai 180 secondi del comando host.
Errore, timeout o abort revocano il controllo accodato e mantengono la barriera.
Un'identità autorizzata ma non ancora osservata non permette un secondo tentativo
incerto. Eventi tardivi del candidato vengono ancora associati al record interno
nascosto; il retry è possibile solo dopo la sua conferma terminale. Un errore
durante la scrittura non cambia l'oggetto logico in memoria né libera i tool.

Il journal registra identità del runtime, PID proprietario e avvio del processo
osservato tramite `ps lstart` come nell'helper host dell'albero processi. Un PID
riutilizzato con avvio diverso non conta come il vecchio proprietario. Una nuova istanza
non può riconciliare una transazione il cui runtime precedente risulta ancora
vivo. Quando quel runtime è terminato, la transazione passa a `recovery`:
vecchia esecuzione e candidati incerti vengono tutti ritirati, la memoria padre
può di nuovo utilizzare gli strumenti di revisione, e il figlio richiede un
nuovo checkpoint esplicito prima di ricevere lavoro. Record, storico e snapshot
sono recuperati dalla cartella originale. Il journal non viene cancellato e
nessuna vecchia memoria viene rimessa in uso per aggirare un errore.
Se un journal precedente manca dell'identità di avvio, oppure il sistema non
permette di verificarla, il controller mantiene prudentemente il blocco finché
quel PID risulta vivo: non termina mai un processo estraneo per sbloccarlo.
Un journal privo anche del PID proprietario non viene riconciliato
automaticamente: manca l'evidenza host necessaria dell'arresto del runtime.

Antigravity conserva le definizioni dinamiche nel profilo privato della CLI:
dopo una riapertura completa il padre deve ricreare la definizione originale
con il suo `define_subagent`, prima del nuovo checkpoint. Un controllo locale
verifica la definizione **prima** di acquisire la barriera; se manca, restituisce
un errore immediato e lascia disponibili gli strumenti nativi del padre.

Le autorizzazioni aggiunte successivamente **dal padre** non entrano nel figlio.
Un messaggio direttamente autorizzato dall'utente nella sottochat può invece
aggiungere i suoi grant dopo il commit, tramite il percorso preesistente
`apply_child_user_grants`. La verifica dello snapshot confronta i byte durante
ogni transazione, prima di quella successiva consegna esplicita.

## Prove riproducibili

`scripts/probe_native_child_replacement.py` interroga le quattro CLI reali con
un server modello deterministico locale e profili privati. I rapporti
`.cache/child-replacement-<provider>-final/report.json` passano 13 controlli:
nuovo ID, originale fermo prima della creazione, riassunto esatto nella richiesta
modello del nuovo figlio, assenza della vecchia memoria e della memoria padre,
stesso modello, stesso PID padre e nessun residuo al termine.

`scripts/probe_child_replacement_engine.py` passa attraverso `engine.chat`,
controller reali, hook e CLI reali. I rapporti
`.cache/child-replacement-engine-<provider>-verified/report.json` passano 14
controlli: due ricambi consecutivi, una sola sottochat/titolo, snapshot invariato,
tool bloccati durante il checkpoint, risposta iniziale nascosta, grant tardiva
padre negata, messaggio trattenuto fino al commit, continuazione nativa riuscita,
vecchio UUID respinto, memoria padre conservata e processi tutti raccolti.
I profili hanno solo credenziali sintetiche per il server loopback; nessuna
impostazione o CLI globale viene modificata. Il codice di uscita nativo viene
conservato: per i server ACP l'engine termina intenzionalmente il proprio
processo alla chiusura (`-9`), poi ne verifica la raccolta e l'assenza di residui.

`tests/test_native_child_replacement.py` copre commit, replay, doppia creazione,
prompt alterato, abort, errore di scrittura, timeout incerto, evento tardivo,
scope invariato, ID ritirati, titolo e callback del contesto, ricevuta terminale
Antigravity, schema/link del journal e recovery dopo restart in ciascuna fase.
`tests/test_child_replacement_storage_feasibility.py` verifica gli invarianti
di cartella, snapshot, alias e storico. Le prove non usano un giudizio del modello
come risultato di un test.

La stessa sonda accetta `--restart-recovery`: arresta il primo engine dopo
`contextReplaced` e prima di `release`, attende il terminale del processo,
riapre lo stesso padre logico, verifica il ritiro dei candidati incerti e
richiede un nuovo checkpoint recuperando il record da disco. Nel caso AGY
ricrea prima la stessa definizione tramite il tool nativo del padre.
I rapporti `.cache/child-replacement-engine-<provider>-restart-final/report.json`
passano tutti i 15 controlli su ciascuno dei quattro provider, con due processi
nativi distinti attesi e tutti terminati. La verifica ulteriore AGY della
ricevuta Stop si trova in
`.cache/child-replacement-engine-antigravity-terminal-verified/report.json`.
La raccolta finale dei rapporti e dei gruppi processo controllati è
`.cache/child-replacement-final-evidence.json`; la verifica successiva del
commit sotto lock e del riavvio AGY è
`.cache/child-replacement-engine-antigravity-restart-lock-verified/report.json`.

## Padre inattivo: checkpoint differito implementato

`chat-run.replaceContext` distingue la presenza effettiva della CLI. Con padre
vivo usa sempre quel processo. Con padre inattivo, il normale salvataggio della
sottochat chiama `engine.native_child_offline`: il helper host verifica il
runtime precedente, il record originale e la configurazione, scrive
`offlineCheckpoint` nel journal e blocca le vecchie identità **prima** di salvare
il riassunto. Il risultato è `nativePending: true`, mai `contextReplaced`.
Il helper scrive metadati; non esegue una CLI sostitutiva o un modello.

La conferma del salvataggio marca il checkpoint persistito. Se il processo
muore tra journal e chat, i controlli rimangono negati e il salvataggio deve
essere ripetuto; se muore tra chat e conferma, la ripresa verifica direttamente
riassunto e indice `through` sul disco. Un errore non cancella il journal e non
riammette una generazione vecchia. La relativa barriera nel pool copre anche
finestre diverse e impedisce input concorrenti durante il commit.
Anche dopo un errore che libera la barriera temporanea del pool, i followup e
i controlli ordinari consultano il journal persistito e rimangono negati finché
il checkpoint non è stato applicato; una chat salvata a metà non aggira il blocco.

Alla successiva richiesta del padre, il pool trattiene l'input e avvia una
breve manutenzione nella normale sessione del padre con il suo contesto
salvato. Provider, modello, effort, permission mode, MCP e `historyVersion`
mantengono la stessa chiave di sessione del successivo messaggio. Il controllo
applica ogni checkpoint con le primitive native, aspetta l'ACK verificato,
effettua `release`, quindi consegna il messaggio utente nella stessa CLI.
Stop annulla la consegna differita; un semplice `ok` senza `contextReplaced`
e token non libera lavoro. Il prompt di manutenzione non include il nuovo
messaggio utente o i suoi allegati. Anche il `followupPrompt` usato da una CLI
già viva contiene soltanto l'istruzione di manutenzione. Stop associa l'ID
utente differito al turno host interno e chiude quest'ultimo; lo stop di
un'altra richiesta o finestra non annulla quella manutenzione.

Per Claude, Qwen, Grok e Antigravity la nuova generazione usa il record e lo
snapshot originali. Antigravity conserva nel journal gli argomenti del suo
`define_subagent` riuscito e li ricrea nativamente nella nuova sessione: durante
questa fase il gate ammette soltanto quella definizione esatta.

Per Codex v1 viene conservata soltanto la rollout del figlio conosciuto nel
journal host protetto. La nuova CLI carica quel file nativo, controlla UUID e
capacità di input diretto, poi esegue `thread/revert` e il checkpoint sullo
**stesso UUID**. Il figlio rimane bloccato fino alla verifica del testo esatto.
Non viene trasferita la conversazione del padre. La cattura periodica e quella
in chiusura conservano gli archivi; eventuali record parziali sono ignorati.
L'interruzione del turno di checkpoint aspetta il `userMessage` nativo esatto:
interrompere immediatamente dopo `turn/start` può precedere la persistenza
dell'input e perdere il checkpoint.

Le sonde `.cache/child-replacement-engine-<provider>-offline-1/report.json`
verificano per i quattro provider due cicli padre chiuso → salvataggio offline
→ nuova sessione → applicazione nativa, con 15 controlli ciascuna. Includono
crash dopo scrittura della chat, due ricambi, snapshot statico, titolo, output
di checkpoint nascosto, blocco vecchie identità e messaggi, successiva
continuazione e assenza di processi residui. I test di
`tests/native-child-offline.test.js` usano anche il vero helper Python e la
transazione `chat-storage`; `tests/test_native_child_offline.py` copre riavvio,
errori disco, collegamenti, runtime ancora vivo, configurazione e rifiuto v2.
La sonda `.cache/codex-offline-child-native-routing/report.json` conferma due reset
offline Codex 0.154.0 sullo stesso UUID, due nuove sessioni del padre,
continuazione user→child, continuazione tramite `multi_agent_v1.send_input`
del nuovo padre e lettura del risultato tramite MCP: 12 controlli positivi,
tre processi nativi tutti terminati.
Il test con byte UTF-8 realmente troncati verifica che pump/close preservino
l'ultimo archivio valido senza interrompere il cleanup.

La regressione completa finale ha passato 1.773 test Python in 138 moduli e
1.172 test Node, con hash dei sorgenti invariati durante ciascuna esecuzione.
La successiva correzione del blocco persistito su followup/controlli dopo errore
è verificata con 20 test Node mirati. Rapporti, PID, confronto degli hash e
audit di 176 gruppi processo delle sonde sono raccolti in
`.cache/child-offline-final-evidence.json`: nessun residuo delle sonde o delle
suite complete al controllo finale.

`tests/chat-offline-checkpoint.electron.cjs` verifica il percorso visibile con
main, preload, IPC, storage, helper Python, pool e renderer reali. Il solo
confine provider è deterministico e restituisce un ACK mancante: il riassunto
rimane salvato, la UI mostra l'errore, followup e controlli restano bloccati.
Una seconda manutenzione sospesa viene fermata col pulsante Stop; messaggio
iniziale e testo accodato restano persistiti, e il testo accodato torna
modificabile dopo la riapertura. La prova non avvia CLI provider o legge
credenziali. La cartella `.cache/offline-checkpoint-electron-<timestamp>`
conserva rapporto, log, ricevute e verifica dei processi.
La verifica finale del 28 settembre è
`.cache/offline-checkpoint-electron-20260928-003540/report.json`: 4/4 scenari,
21/21 test Node mirati sui raccordi, Electron PID 56900 e helper Python
57290/57302 terminati. `processes.json` nella stessa cartella conferma
l'assenza di residui senza interventi di pulizia forzata.

## Cancellazione fisica dell'archivio

La cancellazione di una sottochat rimuove anche le copie nel journal nativo del
padre: generazione, checkpoint, prompt transazionale, rollout Codex e definizioni
esclusive del figlio. Le definizioni condivise, le generazioni degli altri figli
e i loro snapshot originali restano disponibili. Rimangono soltanto le identità
eliminate, necessarie a impedire riprese o scritture tardive della vecchia memoria.

`engine/native_child_delete.py` mantiene lo stesso lock dei writer nativi durante
il journal di cancellazione, la rimozione selettiva, la cancellazione delle
cartelle e il commit del padre. Il journal di retry viene scritto prima di
eliminare dati nativi: un errore disco consente di completare la cancellazione
alla riapertura. Una transazione di contesto attiva del padre o di un figlio
rifiuta l'operazione prima della rimozione; la barriera host impedisce anche che
una nuova compattazione parta durante la cancellazione. Il padre resta vivo.
Le catture Codex ricontrollano le identità eliminate sotto lock e i salvataggi
nativi tardivi non possono ricreare la cartella del figlio.

`tests/native-child-delete.test.js` verifica su disco rimozione delle sentinelle,
riapertura, salvataggi obsoleti, retry dopo errore, definizioni condivise e lock
fra processi. La regressione mirata passa 83 test Node e 92 test Python.
`tests/chat-subagent-delete.electron.cjs` usa renderer, IPC, storage e helper
Python reali nel layout canonico isolato: 7 controlli positivi, incluso il
journal del fratello conservato. Ricevuta:
`.cache/native-child-delete-electron-20260928-012339/report.json`; Electron
PID 66318 terminato con codice 0, nessun processo del gruppo residuo e nessuna
pulizia forzata.

## Transcript nativi dei figli archiviati dentro il runtime del padre

Una fixture ha riprodotto un accesso residuo: prima della correzione,
`Policy.can_read`, `path_is_readable` e `read_authorized_file` permettevano di
leggere `brain/<figlio>/.system_generated/logs/transcript_full.jsonl` nel runtime
Antigravity del padre anche dopo l'archiviazione. La ricevuta iniziale è
`.cache/native-archive-access-before.json`.

`engine/native_archive_access.py` revoca questi accessi usando le identità
host dei figli archiviati, tutte le generazioni sostituite e le identità
eliminate conservate dopo lo svuotamento. Il controllo legge l'autorità
corrente anche quando il padre mantiene uno scope precedente all'archiviazione.
Copre gli storici Antigravity, i transcript e metadati di subagent Claude/Qwen,
le sessioni e copie dei risultati Grok, le rollout Codex e gli output nativi
Claude riconducibili al figlio. L'indice di ricerca e il log diagnostico
condiviso Grok diventano privati quando possono includere figli archiviati.
I transcript del fratello, gli output ordinari e gli elenchi del runtime
restano disponibili. Symlink e alias del percorso del progetto non riaprono
l'accesso.

La stessa revoca vale per l'hook dei file e per le letture host/MCP. Ricerche
ricorsive, copie, archivi e letture inline di un albero che contiene questi
storici vengono rifiutate; una semplice lista della cartella rimane ammessa.
La verifica dei percorsi shell resta quella documentata da YAAM: non è un
sandbox del sistema operativo e non intercetta ogni percorso calcolato da un
programma esterno o ogni copia di testo creata in precedenza.

L'archiviazione conserva i log nativi e ne revoca l'accesso. Lo svuotamento del
cestino esegue invece anche la pulizia fisica descritta sotto: non equivale alla
sola revoca dei permessi e non richiede l'arresto del padre.

Regressioni: `tests/test_native_archive_access.py` e il caso integrato in
`tests/native-child-delete.test.js`, con vero storage, cancellazione, riapertura
e salvataggio obsoleto. L'entrypoint installato dell'hook è eseguito come processo
nei cinque protocolli provider, con fixture e HOME isolati, senza avviare CLI
provider o leggere credenziali. Ricevute e audit processi finali:
`.cache/native-archive-access-final/report.json`.

## Svuotamento: copie native e pulizia differita

`engine/native_runtime_delete.py` rimuove i depositi dedicati al figlio nei runtime
YAAM attivi e salvati: cartella brain Antigravity, transcript/metadati Claude e
Qwen, cartelle di sessione e risultati Grok, rollout Codex e output nativi Claude.
La selezione usa identità esatte, tutte le generazioni eliminate e il lock host.
Non segue home collegati con symlink e non apre home globali. I runtime condivisi
e i depositi del fratello rimangono presenti. La vecchia sessione salvata diventa
inutilizzabile tramite la generazione host e la rimozione del suo riferimento;
non viene più cancellata indiscriminatamente l'intera cartella salvata.

La cancellazione fisica usa solo identità del journal host e dei record nativi
primari. Gli alias inferiti dal testo del figlio restano esclusi: una risposta
`subagent_id: <UUID-padre>` non può autorizzare la rimozione del padre.

La lease `native_runtime_lease` resta condivisa per tutta la vita del runtime;
la riscrittura dei file condivisi richiede esclusività e verifica del vecchio
PID. Un controllo istantaneo degli handle, da solo, non basta: una CLI viva
potrebbe riaprire il log dopo il controllo e perdere un append del fratello.
Non viene terminato il padre per acquisire questa lease.

SQLite lavora su una copia privata ottenuta da descrittori verificati con
`O_NOFOLLOW|O_NONBLOCK`; non apre il percorso mutabile originale. La copia
comprende il WAL, usa transazioni, `secure_delete`, FTS rebuild, `VACUUM` e
checkpoint. Una ricevuta durevole precede la rimozione dei sidecar e la
pubblicazione. Crash dopo unlink WAL, errore di pubblicazione, sostituzione ABA
con symlink e FIFO sono coperti da regressioni. Un nuovo provider non parte
finché una pulizia pendente impedisce di recuperare quella pubblicazione.
Le cartelle temporanee SQLite sono metadati host non leggibili dai tool.

`native_parent_delete.py` correla chiamate e risultati usando ricevute native
strutturate, conservando call ID e hash nel journal prima delle mutazioni.
Le copie di checkpoint sono rimosse solo quando corrispondono esattamente al
prompt della chiamata eliminata e alla sua sorgente. La prosa autonoma del padre
rimane intatta, anche se contiene lo stesso testo. Record multipli mantengono
le chiamate del fratello. Le copie ripristinate tardivamente sono ripulite con
le correlazioni durevoli anche quando la ricevuta originaria è già scomparsa.

| Provider | Depositi dedicati / righe proprie | Copie correlate nel padre |
| --- | --- | --- |
| Claude | Transcript, metadati, output nativi | Blocchi tool/result, notifiche, coda e indice `last-prompt`; UUID della catena conservati |
| Qwen | Transcript dedicati | Function call/response, telemetria e notifiche native |
| Grok | Sessioni, output, log e righe SQLite | `chat_history`, ACP `updates`, eventi, prompt history; indice `session_docs`/FTS ricostruito dalla storia ripulita |
| Codex | Rollout e righe proprie nei sei database noti | Coppie function call/output correlate e copie degli item nel database della storia; verificato con fixture del formato nativo |
| Antigravity | Brain, database dedicato `conversations/<child>.db`, annotazioni e righe `conversation_summaries` | **Non completato:** database misto del padre con `steps.step_payload` protobuf; il cestino resta pendente quando contiene riferimenti al figlio eliminato |

La provenienza dei 204 caratteri Grok è ora chiarita: il checkpoint apparteneva
alla **seconda** generazione, conservata intenzionalmente dalla precedente
sonda. Non era prova di un residuo della prima generazione eliminata. La nuova
prova rimuove prima una generazione e poi l'altra: preserva il checkpoint mentre
la seconda resta presente, quindi lo elimina dalla storia e ricostruisce l'indice.
Le risposte autonome `PARENT_GENERATION_*` rimangono. La sonda sulle copie di
formati reali prodotti dalle precedenti istanze sintetiche ha 27 controlli:
`.cache/native-parent-erasure-20260928-023456/report.json`.

**P non è ancora universale per Antigravity.** La fixture nativa osservata contiene
anche `.system_generated/messages/*.json` con `stepPayload` base64, copie in
`logs/transcript*.jsonl`, chunk e `steps/<idx>/output.txt`, oltre al database del
padre. La correlazione sicura disponibile è
`.system_generated/subagents/<child>.json`: `conversationId`, `spawnStepIndex`
e descrittore del subagent. Per completare quel ramo serve un adattatore AGY che
ricostruisca o modifichi selettivamente i payload dei passi e le loro copie,
conservando passi propri del padre e fratelli. Non è dimostrata un'impossibilità
nativa; non è stata tentata una riscrittura alla cieca del protobuf né modificato
il codice AGY/context/generations/replacement riservato all'altro incarico.
La ricevuta `nativeDeletionPending` segnala espressamente questo residuo, senza
presentare l'archivio come completamente eliminato.

Le regressioni mirate e l'audit processi di questa prosecuzione sono in
`.cache/native-parent-delete-final/report.json`. Le suite complete restano
responsabilità del coordinatore dopo il congelamento dei sorgenti.

## Limiti del perimetro

- Le vecchie sessioni Antigravity prive della definizione originale registrata
  e le vecchie sessioni Codex prive della rollout privata verificabile vengono
  rifiutate prima della modifica offline. Non viene inventata la configurazione
  originaria e non viene usato un archivio globale della CLI.
- Un figlio Codex v2 esistente può mantenere `canAcceptDirectInput=false` anche
  dopo l'attivazione del catalogo v1. La ripresa rifiuta tale risposta prima
  di `thread/revert`, mantiene il checkpoint pendente e non dichiara un reset
  della sua memoria cifrata. Questi dati legacy non sono attestati come
  universalmente compattabili.
- La ripresa deve usare provider, modello ed effort originali del figlio. Un
  cambio di selezione rifiuta la manutenzione e conserva la barriera; il
  checkpoint non modifica silenziosamente la scelta dell'utente.
- La verifica locale usa CLI vere e richieste modello registrate su endpoint
  deterministici. Non misura affidabilità statistica del modello remoto nel
  seguire il controllo; un modello che devia dagli argomenti viene bloccato,
  con errore esplicito e memoria ancora sospesa.

Riferimenti pubblici delle primitive: [Claude subagents](https://code.claude.com/docs/en/sub-agents),
[Qwen subagents](https://qwenlm.github.io/qwen-code-docs/en/users/features/sub-agents/),
[Grok subagents](https://docs.x.ai/build/features/subagents),
[Antigravity subagents](https://antigravity.google/docs/subagents?tab=cli).
La distinzione tra tool del modello e protocollo host è verificata anche contro
[Claude Query](https://raw.githubusercontent.com/anthropics/claude-agent-sdk-python/main/src/claude_agent_sdk/_internal/query.py),
[Qwen ControlDispatcher](https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cli/src/nonInteractive/control/ControlDispatcher.ts),
[Grok headless](https://docs.x.ai/build/cli/headless-scripting) e
[Antigravity headless](https://antigravity.google/docs/cli/headless/).
