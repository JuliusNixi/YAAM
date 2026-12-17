# Subagenti: provider e protocolli nativi

Il catalogo YAAM contiene `openai`, `claude`,
`grok`, `qwen`, `antigravity`: tutti dispongono di delegazione nativa. Gemini
non è un sesto adattatore YAAM; un modello Gemini può essere selezionato dietro
Qwen o Antigravity. Il produttore del modello non determina il protocollo.

## Matrice verificata

L’ultima prova integrata ha usato le CLI installate di Codex, Claude e
Antigravity con endpoint di inferenza su localhost e progetti temporanei.
Per Grok e Qwen la tabella riporta le verifiche precedenti.

| Provider | CLI osservata | Creazione | Controllo dalla sottochat Electron |
| --- | --- | --- | --- |
| OpenAI | `codex-cli 0.170.0` | Primitive native di collaborazione | `turn/start` sul thread figlio e `turn/interrupt` con l’ID del turno. YAAM interroga `thread/read` quando deve recuperare tale ID. |
| Claude | `2.1.328` | `Agent` nativo | Arresto mediante `control_request.stop_task`. Messaggi tramite lo strumento nativo del padre. |
| Grok | `1.0.41 (4220f3b224a6)`, verifica precedente | Delegazione nativa della CLI | Il padre esegue la richiesta tramite i propri strumenti nativi. |
| Qwen Code | `0.24.1`, verifica precedente | `agent`/`Agent` nativo | Il padre esegue la richiesta tramite i propri strumenti nativi. |
| Antigravity | `1.5.18` | `define_subagent` e `invoke_subagent` nativi | Stop cooperativo tramite `PostInvocation`, confermato da `Stop` con `fullyIdle=true`. Il padre riprende lo stesso UUID con `send_message`. |

Per i comandi inoltrati al padre, YAAM aspetta una prova osservata sul figlio:
arresto nativo, nuovo input, oppure nuova assegnazione in esecuzione. Accodare
la richiesta non equivale a consegnarla. Il timeout restituisce un errore e,
se la richiesta era già inoltrata, segnala che l'esito non è noto. Le richieste
MCP del padre che non hanno un RPC diretto restituiscono invece subito il
nome dell'operazione nativa da utilizzare: il padre non può attendere una
risposta da sé stesso mentre la sua chiamata MCP è ancora aperta.
I parser riconoscono ricevute native riuscite e memorizzano separatamente gli
input del padre e dell'utente. Una chiamata iniziata, un risultato assente o
un risultato di errore non costituiscono una consegna.

Antigravity distingue l'interruzione da `Killed`: il secondo stato è
permanente e non viene usato dal pulsante Stop. La nuova integrazione usa
`PostInvocation.terminationBehavior=terminate` e attende `Stop` con
`TERMINAL_CUSTOM_HOOK/fullyIdle` prima di confermare. L'arresto è cooperativo,
alla fine dell'invocazione corrente; scade esplicitamente dopo 25 secondi
senza ricevuta. La [prova completa](antigravity-followup.md) conferma Stop
host e ripresa sullo stesso UUID, processo e transcript nativo.

Nella CLI Antigravity 1.5.18 un incarico nativo in un solo messaggio può
essere troncato prima di raggiungere il modello. YAAM rifiuta gli incarichi
iniziali oltre 47 KiB. Per compattare o ripristinare un figlio sul trasporto
TUI divide automaticamente i checkpoint più grandi in blocchi UTF-8 da 24
KiB. Prima del commit verifica mittente, ordine, contenuto e ricevuta finale.
Il limite è 512 KiB per figlio, permessi inclusi, e 1 MiB complessivo per
il reset del padre. La prova con due figli ha verificato 435.373 byte nella
richiesta effettivamente ricevuta dal modello, senza includerli nel contesto
del fratello. La prova a freddo ha verificato 202.196 byte.

## Configurazione ed ereditarietà

`subagent_capabilities.py` distingue supporto nativo del provider, disponibilità
della specifica sessione e disponibilità del protocollo host. Una lista tool
assente significa disponibilità sconosciuta, non assenza di supporto. Una
lista esplicita priva dello strumento di creazione o un errore nativo di capacità
richiedono che il padre comunichi il limite. L’utente può allora autorizzare
`create_managed_subagent` dalla chat padre. La richiesta mostra incarico,
modello, effort e motivo. La sessione del padre conserva la sua configurazione.
Per un adattatore dichiarato esplicitamente privo di subagenti nativi, YAAM
offre direttamente la creazione gestita.
Non è stata verificata una soglia minima universale di effort per Claude.

Il MCP Python `YAAM_subagent_name_sys` viene iniettato anche con KB vuota in
tutti e cinque gli adattatori. Claude e Qwen ricevono l'allowlist di tutti i
tool di sistema esportati, non un elenco parziale scritto a mano.

Il figlio eredita modello ed effort. Per impostare valori diversi l’utente può
scrivere su una riga `Subagente "Revisione parser": modello=sonnet, effort=high`.
Omettendo il titolo, la selezione vale per i figli creati da quel messaggio.
Il padre può trasmettere alla CLI soltanto le deroghe autorizzate per l’incarico.
Se lo schema nativo non accetta una selezione, il padre ne segnala il limite.
Claude riceve `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` e il modello predefinito
del padre. Nelle chat con isolamento attivo, YAAM abilita la selezione nativa
per singolo incarico e controlla i valori nell’hook di creazione.
`--append-subagent-system-prompt` applica le regole del figlio e
`--forward-subagent-text` rende disponibile il suo output completo. Qwen
riceve `--max-subagent-depth 1`. Le altre restrizioni sono verificate dagli
hook di isolamento e dagli snapshot YAAM, non da presunti flag universali.

L'engine mantiene il processo del padre finché esistono incarichi non risolti.
La fine nativa del figlio produce `waiting`; solo la verifica esplicita del
padre può produrre `completed`. Notifiche di stato e controllo viaggiano sulla
sessione esistente. Un figlio gestito autorizzato usa una conversazione privata
del medesimo provider, con lo snapshot dei permessi, una coda persistente e
gli stessi controlli di revisione e archiviazione dei figli nativi.
Anche i workflow senza chat interattiva utilizzano il trasporto nativo
interattivo e ricevono notifiche del bridge sul medesimo processo. Una
revisione automatica dei figli conserva un precedente errore del compito
del padre; solo un nuovo messaggio effettivo apre un incarico indipendente.

Due prove riproducibili con le CLI installate e un modello locale controllato
coprono la compattazione e la ripresa. `scripts/smoke_codex_v1_engine.py`
verifica due checkpoint del medesimo thread Codex nella home temporanea
privata della sessione. `scripts/probe_child_replacement_engine.py --provider
claude --claude-child-selection --output <directory-nuova>` verifica sul
protocollo effettivo un padre Opus/high e un figlio Sonnet/medium. Dopo ogni
checkpoint il figlio conserva la sua configurazione. Alla prima ripresa con
`SendMessage`, YAAM ripristina la sintesi nel messaggio consegnato a Claude
e conserva nella sottochat il testo originale del mittente. Aggiungendo
`--offline-restart` la prova riavvia due volte il processo del padre e
verifica 19 condizioni, tra cui la revisione del figlio prima del nuovo
messaggio utente, il rifiuto dell’ID nativo ritirato e il ripristino dello
snapshot originale.

Le nuove sessioni Codex selezionano il protocollo nativo v1 con il catalogo
pubblico derivato dalla CLI a ogni avvio. V1 usa `fork_context=false` e una
prima riga obbligatoria `[YAAM task title] Titolo specifico` nel proprio campo
`message`, perché non espone `task_name`. Input leggibile e due reset dello
stesso figlio sono verificati anche con inferenza remota:
[rapporto Codex v1](codex-v1-production.md). Le sessioni v2 già aperte non
vengono migrate; i limiti v2 descritti sotto restano applicabili a quelle.

Le nuove sessioni Qwen usano ACP e `rewindSession`, preservando i figli:
[rapporto Qwen](qwen-agy-parent-context-followup.md). Per la compattazione dei
figli Claude/Qwen/Grok/AGY è verificato il ricambio nativo nella stessa
sottochat, con ID attivo distinto dagli ID ritirati e snapshot conservato:
[generazioni native](native-child-generation-replacement.md). Anche il percorso
offline è verificato sui cinque provider: 72 controlli nativi complessivi e
quattro scenari Electron sul recupero dagli errori. Il reset padre AGY
è integrato nelle nuove sessioni TUI POSIX, con cronologie testuali
integrali, conferma host e recupero dopo interruzione:
[integrazione AGY e limiti](agy-parent-integrated-final.md). Le nuove prove
child-only AGY sullo stesso trasporto passano 43 controlli aggiuntivi,
inclusi i dinieghi distinti per ogni checkpoint.

## Evidenze primarie e limiti

- [OpenAI: subagenti](https://developers.openai.com/codex/subagents).
  Primitive di collaborazione, ereditarietà e configurazione agenti. Lo schema
  dei controlli è stato generato anche dalla CLI installata con
  `codex app-server generate-json-schema --experimental`: controllati
  `TurnStartParams`, `TurnInterruptParams`, `TurnSteerParams`,
  `ThreadReadParams` e `ThreadQueueAddParams`.
- [Anthropic: subagenti](https://code.claude.com/docs/en/sub-agents) e
  [SDK Python ufficiale](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py).
  Verificati variabili di modello/profondità, prompt del figlio, inoltro testo,
  ereditarietà effort e controllo `stop_task`. La compatibilità riguarda la
  CLI osservata; versioni precedenti possono non implementare tutti i flag.
- [Qwen Code: subagenti](https://qwenlm.github.io/qwen-code-docs/en/users/features/sub-agents/),
  [tool agent](https://github.com/QwenLM/qwen-code/blob/main/docs/developers/tools/task.md) e
  [controller SDK](https://github.com/QwenLM/qwen-code/blob/main/packages/cli/src/nonInteractive/control/controllers/systemController.ts).
  Il modello può appartenere a produttori differenti; la delegazione continua
  a essere quella della CLI Qwen. `model: inherit` evita un cambio volontario.
- [Grok: riferimento CLI](https://docs.x.ai/build/cli/reference).
  Confermati protocollo ACP e controllo della funzionalità nativa
  `--no-subagents`; il flag non viene usato nelle chat ordinarie.
- [Antigravity: subagenti](https://antigravity.google/docs/subagents?tab=cli) e
  [modalità headless](https://antigravity.google/docs/cli/headless/).
  Confermati `invoke_subagent`, modello ereditato e ciclo nativo. Le capacità
  di comunicazione native sono più ampie della policy YAAM e richiedono gli
  hook per impedire comunicazioni tra figli e letture del padre.

I test riproducono i protocolli con processi stdio separati e directory
temporanee. Coprono iniezione MCP, ACK/rifiuti/timeout, conservazione del PID e
lettura/verifica/risoluzione del risultato mediante bridge HTTP reale. Non
equivalgono a una prova pagata con ogni combinazione di modello, effort e
account dei cinque provider. Nessuna istanza YAAM già aperta viene arrestata.

Sono state inoltre eseguite due prove reali Codex con `gpt-6-astra`, effort
`ultra`, directory dati separate e limite di 120 secondi. Entrambe hanno
creato un solo figlio «Verifica separata»: comando `pwd`, risultato
`YAAM_NATIVE_OK`, lettura tramite `read_subagent`, risoluzione esplicita del
padre e uscita regolare del processo. Durate osservate 48,79 e 53,19 secondi;
un solo PID provider per prova (36760 e 40978), entrambi terminati con codice
zero. La seconda prova conferma anche modello, effort e modalità dei permessi
nel record persistito. Le prove sintetiche verificano separatamente la
riattivazione automatica sullo stesso PID dopo la prima risposta del padre.

Limite verificato nel protocollo v2 della CLI Codex 0.154.0: `subAgentActivity` contiene identità
e stato, senza l'incarico iniziale. La prova strumentata ha controllato anche
`PreToolUse`, `PostToolUse`, `rawResponseItem/completed`, `thread/read`,
`thread/turns/list` con `itemsView=full` e `thread/items/list`. L'hook riceve
già `message` cifrato; l'evento grezzo del figlio contiene `agent_message`
con un blocco `encrypted_content`. Le tre API di lettura non espongono quel
task come `userMessage` e non restituiscono l'originale in chiaro.

YAAM abilita gli eventi grezzi e conserva in `native.json.originalAssignment`
l'involucro originale consegnato al figlio, correlando il `call_id` dello spawn
con `subAgentActivity.id`, UUID e percorso nativo del figlio. `inputCapture`
espone provenienza e disponibilità anche nelle letture ordinarie; `original=true`
rende disponibile l'involucro completo. Quando contiene parti cifrate,
`input` resta vuoto: titolo, riassunto e successivi messaggi non lo sostituiscono.
La successiva integrazione v1 conserva invece il `collabAgentToolCall.prompt`
originale in chiaro, verificato anche nelle nuove prove remote su questo account.
La matrice di ogni modello/effort remoto non è stata verificata in modo
esaustivo. Le prove successive dell’engine hanno verificato gli identificatori
dei chiamanti e l’isolamento con le CLI reali dei quattro provider; dove
l’inferenza usa un modello locale controllato, i rapporti lo dichiarano
esplicitamente. Vedere il [rapporto aggiornato](subagent-verification.md).

La prova riproducibile è `python3 scripts/smoke_codex_assignment.py` (richiede
un account Codex autenticato ed effettua una richiesta reale). Il 27 settembre
2026 il run `.cache/codex-assignment-final` ha usato `gpt-6-astra`/`ultra`,
PID 66385, padre `ID-01`, figlio
`ID-02`, chiamata
`call_B5flfq7ioqPtM2rwc4LPv3N4`. Risposta terminale del figlio:
`YAAM_ASSIGNMENT_ORIGINAL_20260927`; risposta terminale del padre:
`YAAM_ASSIGNMENT_PARENT_DONE`; uscita 0 in 22,13 secondi, senza shutdown
forzato. La prova verifica l'uguaglianza esatta del ciphertext fra hook e
involucro nativo, la persistenza e la rilettura tramite il codice YAAM. Non
abilita `persistExtendedHistory`: usa gli eventi grezzi come il trasporto normale.
`result.json`, `events.jsonl`, `hooks.jsonl`, `requests.json` e le registrazioni
`recorded/` appartengono soltanto alla prova; nessuna chat utente viene letta.

*Session identifiers in these testing notes have been replaced with local labels.*
