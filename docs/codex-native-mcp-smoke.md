# Codex reale: task MCP instradati sul figlio nativo

Prova del 27 settembre 2026 riuscita con CLI `codex-cli 0.154.0`, provider
`openai`, modello `gpt-6-astra`, effort `ultra`, policy
`openai:never:danger-full-access:user`. Una sola CLI app-server e un solo figlio
nativo, senza override di modello/effort, `fork_turns="none"`.

Lo script `scripts/smoke_codex_native_mcp.py` usa `run_llm_cli` reale con
`chat_isolation`, `provider_identity`, `naming_scope` e `task_scope`. L'engine
installa i propri hook e gli MCP, incluso `native_mcp_routing`. La fixture crea
solo una chat sintetica in un progetto separato; non legge transcript utente.
La strumentazione registra stdin/stdout degli hook effettivi e il traffico
app-server, senza cambiare decisioni, richieste o risposte. Nessun mock del
provider o del routing.

## Identità e risultato

| Dato | Valore |
| --- | --- |
| PID app-server | `90511` |
| UUID padre | `ID-01` |
| UUID figlio | `ID-02` |
| Chat padre fixture | `mcp-fixture-parent-3beb52eb0ad8` |
| Sottochat figlio | `ID-03` |
| Task figlio creato | `task-9973b3f9` |
| Durata engine | 109,37 secondi |
| Codice CLI / script | `0` / `0` |
| Chiusura forzata | `false` |
| Processi nel gruppo dopo la chiusura | nessuno |

Il padre ha letto il solo task `PARENT_TASK_3beb52eb0ad8484c81aff1c69bafd1d7`.
Il figlio ha ricevuto `{"tasks": [], "total": 0}`, ha creato il solo task
`CHILD_TASK_3beb52eb0ad8484c81aff1c69bafd1d7`, lo ha riletto nella propria lista
e completato. Il task è realmente persistito nel JSON della sottochat;
il task figlio non compare nella lista padre, prima o dopo l'esecuzione.

Il figlio ha chiesto una sola lettura esplicita del file JSON del transcript
padre. L'hook ha autenticato la chiamata MCP e il router ha applicato lo scope
figlio: `read_authorized_file` è terminato con `status="failed"` e testo esatto:

> This file is outside the current chat's authorized context.

Il padre ha poi chiamato `read_subagent` e `resolve_subagent`; quest'ultimo
ha restituito `accepted=true, status="completed"`. Sono presenti entrambi i
`turn/completed` reali, senza errori: turno figlio
`ID-04` e turno padre
`ID-05`. Anche `native.json` del figlio riporta
`status="completed", nativeStatus="completed"`.

## Evidenza di correlazione e controlli

Le 13 chiamate MCP completate hanno un ticket inserito nell'`updatedInput`
dell'hook e identico negli argomenti della chiamata app-server. Il figlio ha
`agent_id` uguale al proprio UUID nell'hook, mentre `session_id` rimane quello
del padre: l'audit confronta l'UUID figlio con il `threadId` dell'evento MCP,
quindi non attribuisce la chiamata alla connessione condivisa del padre.
Non risultano ticket rifiutati né identificazioni errate.

| Operazione | Call ID reale |
| --- | --- |
| Padre: lista iniziale | `exec-ID-06` |
| Figlio: lista iniziale vuota | `exec-ID-07` |
| Figlio: creazione task | `exec-ID-08` |
| Figlio: lista col solo task proprio | `exec-ID-09` |
| Figlio: transcript padre negato | `exec-ID-10` |
| Figlio: task completato | `exec-ID-11` |
| Padre: lettura risultato | `exec-ID-12` |
| Padre: risoluzione | `exec-ID-13` |

Rapporto sintetico versionabile: `docs/codex-native-mcp-smoke.json`.
Evidenze locali complete: `.cache/codex-native-mcp-first/{result.json,audit.json,
events.jsonl,hooks.jsonl,requests.jsonl,subagents.jsonl,parent-task-changes.jsonl}`;
scope, task e cache nativa sono in `work/YAAM-data/chats` dentro la fixture.
Il rapporto include SHA-256 dei quattro moduli rilevanti e dei tre log raw.

Verifica senza altre chiamate al modello:

```sh
engine/.venv/bin/python scripts/smoke_codex_native_mcp.py --audit .cache/codex-native-mcp-first
```

L'audit passa 19 controlli su eventi e file reali. Passano anche i 21 test
di `python -m unittest tests.test_native_mcp_routing` (4,548 secondi) e la
compilazione Python dello script. Una nuova esecuzione reale, a pagamento,
richiede un percorso `--output` non esistente.

## Limiti della prova

La prova riguarda Codex e i server task/isolamento/naming; non estende l'esito
ad altri provider o a ogni tool MCP. È un test sequenziale con un solo figlio.
Le prove concorrenti e di riuso dei ticket sono nei test automatici.

Il piccolo transcript creato inizialmente da `ensure_conversation` conserva
`subagentOrigin.status="running"`: questo harness non esegue la persistenza
finale del livello chat/UI dell'applicazione. L'esito terminale è attestato
separatamente dagli eventi reali, da `resolve_subagent`, dal record engine e
da `native.json`; nessuno stato è stato riscritto a mano per simulare il successo.
I task, invece, sono salvati dal router reale nella sottochat e verificati su disco.

Questa prova aggiunge soltanto script e rapporti. Non modifica i moduli
di routing/isolamento, né riavvia l'istanza YAAM in uso.

*Session identifiers in these testing notes have been replaced with local labels.*
