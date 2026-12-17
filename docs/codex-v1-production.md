# Codex v1 nelle nuove sessioni YAAM

Verifica del 27 settembre 2026, CLI 0.154.0. Le nuove sessioni Codex usano il
protocollo nativo v1 attraverso `model_catalog_json`. L'istanza YAAM già attiva
non è stata riavviata e le sessioni esistenti non sono migrate.

## Implementazione

- `engine/codex_catalog.py` esegue `codex debug models` nell'ambiente del
  provider, con stdin chiuso e timeout di 30 secondi. Deriva un file privato
  temporaneo modificando esclusivamente `multi_agent_version` del modello
  scelto. Senza modello esplicito applica la stessa scelta ai modelli del
  catalogo, lasciando alla CLI la selezione predefinita. Catalogo mancante,
  non valido o modello assente producono un errore esplicito prima dell'avvio.
  Nessun catalogo dei test è referenziato in produzione.
- `engine/codex_permissions.py` passa l'override all'avvio di app-server e
  conserva modello/effort richiesti; apre la cronologia paginata. Il file
  temporaneo vive fino alla fine del processo. Compaction e typing hints non
  passano per l'abilitazione v1. `nativeProtocol` conserva fonte, hash e metadata
  del catalogo anche dopo un seguito sullo stesso processo.
- `engine/codex_assignment.py` conserva il `prompt` originale di uno spawn
  completato con mittente verificato e unico UUID destinatario. Replay e
  `sendInput` non possono sostituirlo. Il precedente percorso v2 continua a
  segnalare correttamente gli incarichi cifrati.
- La chiamata v1 viene mostrata prima dello spawn, ma il figlio nasce nel
  registro solo quando è noto il vero UUID: questo evita di inviare il call ID
  `exec-…` agli RPC di controllo. La correlazione usa il payload della CLI,
  senza euristiche sull'ordine degli eventi.
- `engine/file_access_hook.py` riconosce i nomi v1 diretti, con `__` e
  concatenati. Richiede `fork_context is False`, task esplicito e identità
  modello/effort compatibile con il padre. V1 non espone un argomento titolo:
  **prima dello spawn** il campo nativo `message` deve iniziare con
  `[YAAM task title] Titolo specifico`, seguito dal task su altre righe.
  Titolo assente, generico o più lungo di 80 caratteri provoca un diniego.
  L'engine usa quel nome iniziale e conserva anche l'intestazione nell'input
  originale; segue il naming immediato tramite `report_subagent_name` sull'UUID.
  Il formato è spiegato nel prompt iniziale e nel messaggio del gate. Restano applicati
  i divieti di delega/lettura/comunicazione del figlio e i controlli sugli archivi.

## Prove reali

`scripts/smoke_codex_v1_engine.py` attraversa `run_llm_cli`, app-server
installato, hook YAAM, routing MCP e `NativeContextControl` di produzione.
Il modello è controllato da un endpoint Responses locale; gli esiti degli
strumenti e degli RPC provengono dai processi reali. La prova verifica input
esatto, un solo figlio, task separati e completati, diniego del transcript
paterno, snapshot dei permessi immutabile, diniego tramite MCP di un nuovo
grant del solo padre, due reset consecutivi, cronologia paterna invariata e
seguito nativo sullo stesso figlio.

Run definitivo `.cache/codex-v1-engine-titled`: 45,376 secondi, PID 8670,
figlio `ID-01`, CLI e script terminati 0.
Il grant iniziale resta disponibile nel suo snapshot; un nuovo grant effettivo
del padre viene negato dal MCP del figlio dopo entrambi i reset. Il task del
figlio viene completato tramite MCP, separatamente dal task paterno.
Risultati e hash persistiti (file locale `evidence/codex-v1-production.json`).

La prova remota mirata è riproducibile con:

```sh
python3 scripts/smoke_codex_child_context.py --v1-ordinary-login
```

Usa `CodexProtocol`, `CodexAssignmentCapture`, il catalogo di produzione e
`NativeContextControl` originali. La CLI gestisce il proprio login: nessun
file di autenticazione letto, copiato o collegato dal test. Gli hook di prova
risiedono nel progetto isolato; fiducia del progetto e hash del solo hook
generato sono passati come override per invocazione. Nessuna scrittura alla
configurazione globale. Un processo preliminare legge gli hash, viene chiuso
e verificato, quindi parte l'unico processo che svolge il lavoro del modello.

Run definitivo `.cache/codex-v1-context-remote-titled`: 65,14 secondi,
PID 9569, padre `ID-02`, figlio
`ID-03`. Un solo spawn e un solo seguito.
Entrambi i reset restituiscono `contextReplaced=true` sullo stesso UUID.
Dopo il secondo reset il figlio richiama esclusivamente SUMMARY2; OLD,
SUMMARY1 e il token privato del padre sono assenti. Il padre conserva il proprio
token. Metadata finali: `gpt-6-astra`, `ultra`, `paginated`, stato `idle`.
I checkpoint terminarono prima dell'interrupt: i due errori `no active turn
to interrupt` sono conservati nell'audit, e il controller ha verificato i
relativi eventi terminali prima di confermare il reset. Nessun esito dedotto
dal solo tentativo di interruzione.

Tre tentativi preliminari si sono fermati prima di qualsiasi chiamata al
modello: prima la chiave trust del progetto richiedeva una tabella TOML intera;
poi `config/batchWrite` ha rifiutato la scrittura alla configurazione locale.
Il test definitivo usa gli override nativi all'avvio e non scrive il login o
la configurazione utente. Tutti questi processi sono terminati.

## Effort e limiti

Provider e modello restano `openai / gpt-6-astra`. La configurazione e le
metadata native riportano `ultra` per padre e figlio. Nelle richieste HTTP
della CLI osservate sul fixture entrambi usano `reasoning.effort=xhigh`.
Il catalogo originale contiene `multi_agent_reasoning_effort=xhigh`, che YAAM
non modifica. Non si dichiara quindi `ultra` sul wire né si attribuisce al
provider remoto una telemetria non esposta. Non c'è una differenza osservata
fra padre e figlio sul wire; c'è una differenza fra configurazione e wire della
CLI. Cambiarla richiederebbe un'indicazione nativa verificata, non un ritocco
silenzioso del catalogo.

Gli smoke separano le garanzie: routing MCP e grant statici sono verificati
nell'engine con endpoint sintetico; input, metadata e reset sono verificati
anche con inferenza remota. Non viene presentato il primo come prova di
esecuzione remota di tutti gli MCP.

## Regressioni

83 regressioni Python dell'integrazione, 147 di catalogo/permessi/contesto e
26 Node passano (suite parzialmente sovrapposte, non sommate). Le 147 e le
26 sono state ripetute dopo l'obbligo del titolo nella prima riga. I peer CLI offline
ora rispondono a `debug models` con un catalogo rappresentativo, senza leggere
stdin e senza sovrascrivere la registrazione app-server. Nessun timeout è stato
aumentato. È presente anche una prova con pipe reale: discovery fallita o JSON
non valido lascia intatto il seguito destinato all'host.
Altre 43 verifiche di policy file e catalogo passano. I log sono
`.cache/codex-v1-regressions.log`, `.cache/codex-v1-node-regressions.log` e
`.cache/codex-v1-file-regressions.log`. Una precedente selezione della suite
includeva per errore un modulo inesistente (`test_file_access_hook`): 112 test
erano riusciti e il caricamento di quel solo nome falliva; la suite è stata
rilanciata con `test_file_access`.
La fixture del prompt con immagine riconosce e verifica il nuovo hint v1
prima di decodificare il JSON originale; restano i controlli sulla dimensione
del prompt e sui byte effettivi dell'immagine.

Il primo smoke engine ha individuato e corretto l'ID call/UUID. Un controllo
aggiuntivo dei grant ha individuato un difetto del fixture: `current_scope()`
restituisce una copia, da aggiornare e reinviare come unico oggetto. Entrambe
le prove negative sono conservate; non sono presentate come successo.

*Session identifiers in these testing notes have been replaced with local labels.*
