# Routing MCP nativo: prove reali Claude e Grok

Prove del 27 settembre 2026 attraverso `run_llm_cli` dell'engine YAAM, con
progetti e home di configurazione temporanee separate. Ogni esecuzione ha
creato esattamente un figlio nativo. Nessun modulo di produzione, configurazione
utente o provider installato è stato modificato.

Lo script `scripts/smoke_native_mcp_other.py` osserva il trasporto reale,
gli hook effettivi e i risultati di `NativeMCPRouter.authorize/redeem`, senza
cambiare argomenti, decisioni o risposte. Usa i normali login dell'engine,
nessuna configurazione MCP/skill/sessione utente. Le prove non hanno richiesto
login né incontrato rifiuti di autenticazione.

## Esito

| Prova | Claude | Grok, prova conclusiva |
| --- | --- | --- |
| CLI | `2.1.283 (Claude Code)` | `grok 1.0.41 (4220f3b224a6)` |
| Modello reale padre e figlio | `claude-opus-5-5` | `grok-4.7` |
| Effort reale padre e figlio | `medium` | `xhigh` |
| PID CLI | `9292` | `14981` |
| Durata | 49,24 s | 120,30 s |
| Timeout configurato | 180 s | 180 s |
| Esito engine | `code=0` | `code=0` |
| Esito terminale nativo | `result/success`, `end_turn` | `YAAM-prompt: stopReason=end_turn` |
| Codice processo CLI | `0` | `-9`, cleanup dopo il risultato terminale |
| Audit finale | 19/19, exit 0 | 19/19, exit 0 |
| Gruppi di processi residui | nessuno | nessuno |

Entrambi i figli hanno ricevuto la lista iniziale vuota, creato un proprio
task, riletto solo quel task e completato il task. I dati sono persistiti nello
storage autorevole `native-tasks.json` della rispettiva sottochat. Il padre
ha conservato esclusivamente il proprio task e lo ha completato dopo aver
letto e risolto il figlio con `read_subagent` e `resolve_subagent`.

In ciascuna prova il figlio ha tentato una sola lettura MCP del file JSON del
transcript padre. Il router ha rifiutato con il testo esatto:

> This file is outside the current chat's authorized context.

Le 11 chiamate MCP di ogni prova conclusiva sono correlate a un ticket
autorizzato dal vero hook. Claude dichiara il figlio in `agent_id`, mantenendo
`session_id` del padre. Grok dichiara `subagentType` e la sessione del figlio
nel proprio envelope; il router gestisce anche il wrapper `use_tool`.
Non risultano ticket rifiutati o errori di attribuzione padre/figlio.

## Identità verificabili

| Identità | Claude | Grok conclusivo |
| --- | --- | --- |
| Padre nativo | `ID-01` | `ID-02` |
| Figlio nativo / hook | `ad3a664a9b57549e7` | `ID-03` |
| Record engine / chiamata spawn | `toolu_01VDsmZSyURxnsFHiqhASw3X` | `call-ID-04-1` |
| Sottochat | `ID-05` | `ID-06` |
| Task figlio | `task-d3fa9688` | `task-623a276e` |
| Chiamata lettura negata | `toolu_012hBPxJ36Xk18jBMVs1qWLE` | `call-ID-07-3` |
| Chiamata risoluzione | `toolu_013iPWbzEtK8sue8m3BUFyL5` | `call-ID-08-4` |

Gli ID di chiamata e gli ID nativi sono alias dello stesso figlio; non sono
due figli differenti. L'indice persistito e lo snapshot identificano una sola
sottochat per esecuzione.

## Prova Grok iniziale incompleta

La prima prova Grok con default nativo, PID `9296`, è terminata per
`Execution timed out.` dopo 180,26 secondi: CLI `-9`, script `1`.
Il figlio `ID-09` aveva già completato la prova
dei task e del diniego. Il padre `ID-10` aveva
letto il risultato, ma non ancora risolto il figlio o completato il proprio
task. L'audit resta negativo e l'evidenza è conservata integralmente.

Una nuova fixture, sempre con un solo figlio, ha fornito direttamente gli
schemi MCP già noti e richiesto una lettura paginata senza l'intero cache
nativo. Ha raggiunto il risultato terminale entro il timeout. Il processo
ACP non è uscito entro il breve grace period dell'engine: l'engine lo ha
chiuso dopo `end_turn`, con `shutdownForced=true`. Questo codice `-9`
non è presentato come uscita pulita della CLI.

## Limite di selezione effort scoperto

Per la prova conclusiva Grok il harness ha richiesto `grok-4.7`, effort `low`,
valore supportato nei metadati restituiti dalla CLI nella prima esecuzione.
Il percorso engine/CLI ha però dichiarato `configOptions.reasoning_effort.
currentValue="xhigh"` nella risposta a `session/new`. I due `summary.json`
nativi salvati mentre la fixture era attiva confermano, per padre e figlio,
`current_model_id="grok-4.7"`, `reasoning_effort="xhigh"`,
`sandbox_profile="off"`.

Quindi la parità effettiva padre/figlio è provata; **l'applicazione dell'effort
richiesto `low` non è provata e risulta contraddetta dai metadati**. Nessuna
correzione di produzione è stata introdotta qui. Il rapporto JSON distingue
`requestedEffort` dall'effort osservato e riporta
`requestedEffortMatchesObserved=false`.

## Storage task e audit

Durante questa attività il codice dell'engine usa già `native-tasks.json`
come fonte autorevole, per evitare che salvataggi del transcript obsoleti
sovrascrivano task recenti. Il primo collector Claude controllava ancora
`transcript.tasks`: ha restituito script `1` benché l'engine fosse terminato
con `0` e il sidecar contenesse il task completato. Lo script è stato corretto
per leggere `engine.subagent_tasks.read_state`; il replay dell'evidenza Claude
passa tutti i controlli con exit `0`, senza riavviare Claude o cambiare dati.
Il `result.json` originale conserva il falso negativo del vecchio collector;
`audit.json` descrive esplicitamente la correzione. La prova Grok conclusiva
usa già il collector corretto e termina con script `0`.

Il transcript iniziale non passa dal livello di persistenza chat/UI del
harness: può conservare metadati di origine `running`. La conclusione è
verificata su eventi nativi, cache `native.json`, esito delle chiamate MCP e
task autorevoli; nessuno stato è stato aggiustato a mano.

## Riproduzione ed evidenza

Rapporto versionabile: `docs/native-mcp-claude-grok-smoke.json`.
Fixture complete in `.cache/claude-native-mcp-first`,
`.cache/grok-native-mcp-first`, `.cache/grok-native-mcp-low`.
Contengono eventi, richieste, hook, router, snapshot task, esiti terminali,
PID/codici di uscita e SHA-256. La fixture Grok conclusiva conserva inoltre
`provider-session-metadata.json`, con i due summary nativi del test.

Replay senza chiamate al modello:

```sh
engine/.venv/bin/python scripts/smoke_native_mcp_other.py --audit .cache/claude-native-mcp-first
engine/.venv/bin/python scripts/smoke_native_mcp_other.py --audit .cache/grok-native-mcp-low
```

Una nuova prova reale richiede `claude` oppure `grok`, `--output` non esistente
e timeout tra 120 e 180 secondi. Le impostazioni modello/effort non specificate
usano il default nativo. Per Grok è disponibile `--lean` per evitare ricerche
di schema verbose.

Passati anche 23 test `tests.test_native_mcp_routing` in 11,643 secondi e la
compilazione Python del harness. Non sono stati duplicati test Qwen o
Antigravity. Questa verifica copre task, isolamento file e naming dei due
provider, non tutti gli MCP o le combinazioni concorrenti.

*Session identifiers in these testing notes have been replaced with local labels.*
