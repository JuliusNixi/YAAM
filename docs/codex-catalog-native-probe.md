# Codex catalogo v1: sonda pronta e prove eseguite

**Aggiornamento:** catalogo v1 integrato nelle nuove sessioni YAAM e due reset
remoti sullo stesso figlio verificati. Vedi il
[rapporto di produzione](codex-v1-production.md). Questo documento conserva
gli esiti della prima fase esplorativa.

27 settembre 2026, CLI `0.154.0`. **L'override del catalogo consente uno spawn
nativo remoto con incarico in chiaro.** Il reset dello stesso figlio è stato
verificato con app-server reale e inferenza sintetica locale; il reset remoto
non è stato eseguito. Nessuna modifica alla CLI globale o alla produzione YAAM.

## Prova remota effimera

[Script](../scripts/probe_codex_catalog_exec.py), artefatti originali in
`.cache/codex-catalog-exec-live`, risultato persistito (file locale `evidence/codex-catalog-exec-live.json`).
L'avvio ordinario della CLI gestisce il proprio login. Non sono stati letti,
copiati o collegati file di autenticazione. `--ephemeral` evita la persistenza
delle sessioni; `--ignore-user-config` e gli override per invocazione evitano
modifiche alla configurazione globale. La sandbox è `read-only`.

La configurazione richiede `openai / gpt-6-astra / ultra`. Il catalogo è quello
già verificato, identico all'originale salvo `multi_agent_version: v1` per
`gpt-6-astra`, SHA-256
`96d93f72dc8effd4c9ee5fb2e0dab7b51d9990c755265cc26ea2577f237683b4`.

L'evento 6 di `events.jsonl`, `item.completed` / `collab_tool_call`, contiene
`tool=spawn_agent`, l'incarico esatto nel campo `prompt` e il destinatario
`ID-01`. L'evento 8 conferma lo stato terminale
`completed` dello stesso figlio e il token atteso. Un solo spawn, nessuna
ricostruzione dell'incarico tramite un echo. L'evento di wait usa l'echo solo
per verificare l'esito del figlio.

CLI e script sono usciti 0: PID 59584, 16,829 secondi, nessuna terminazione
forzata e gruppo di processi assente. Il flusso `exec --json` non include
metadata separati di modello/effort del figlio: questa prova conferma gli
override richiesti, non telemetria del modello effettivamente servito al figlio.
Non espone neppure gli RPC necessari per verificare il reset remoto.

```sh
python3 scripts/probe_codex_catalog_exec.py --live
python3 scripts/probe_codex_catalog_exec.py --audit-existing .cache/codex-catalog-exec-live
```

Il secondo comando rilegge soltanto il risultato già raccolto.

## App-server reale con endpoint sintetico

[Sonda completa](../scripts/probe_codex_catalog_native.py), esecuzione finale
in `.cache/codex-catalog-native-synthetic-final`,
risultato con hash (file locale `evidence/codex-catalog-native-synthetic.json`).

- Lo spawn v1 avviene tramite il tool nativo `multi_agent_v1__spawn_agent`,
  scoperto in `ALL_TOOLS` e invocato dentro `functions.exec`. Il collector
  accetta anche la forma diretta `functions.spawn_agent`; non impone
  namespace `collaboration` o buste `agent_message` v2.
- Il hook conserva `message` esatto. `collabAgentToolCall` associa il call ID
  al figlio; la cronologia/input nativo del figlio contiene lo stesso testo.
  `fork_context=false`, un solo figlio, token privato del padre assente.
- Metadata del figlio: `openai`, `gpt-6-astra`, `ultra`, cronologia `paginated`,
  `canAcceptDirectInput=true`.
- Sullo stesso UUID, `thread/revert` elimina i turni precedenti e
  `thread/inject_items` inserisce il nuovo checkpoint. Il richiamo successivo
  contiene il token nuovo e non quello vecchio. La cronologia del padre resta
  identica durante queste operazioni.
- Il padre invia poi un seguito attraverso `multi_agent_v1__send_input` e
  attende con `multi_agent_v1__wait_agent`. Lo stesso figlio completa il turno
  conservando solo il nuovo token, senza altro spawn.

Il processo principale PID 54419 e quello del controllo summarizer PID 55122
terminano 0, senza terminazione forzata né gruppi residui. Durata complessiva
38,950 secondi. Il server HTTP locale è chiuso. Questi esiti attestano il
protocollo reale con risposte sintetiche, non l'inferenza remota.

**Effort:** il valore configurato e le metadata native sono `ultra`; le dieci
richieste HTTP locali contengono `reasoning.effort=xhigh`. Il catalogo originale
contiene già `multi_agent_reasoning_effort=xhigh`, lasciato invariato. Si
registra il comportamento della CLI senza equiparare metadata e valore sul wire.

```sh
python3 scripts/probe_codex_catalog_native.py --synthetic
```

La modalità app-server remota è pronta, ma richiede un percorso di login già
autorizzato esplicitamente prima dell'invocazione:

```sh
python3 scripts/probe_codex_catalog_native.py --live --auth-file LOGIN_AUTORIZZATO
```

Il programma non sceglie automaticamente un file di login. `--live` senza
`--auth-file`, oppure `--synthetic` con `--auth-file`, escono 2 prima di avviare
la CLI. Entrambi i controlli sono stati eseguiti. Questa modalità remota non
è stata avviata; il grant richiesto per il file non è arrivato.

## Controllo effettivo degli strumenti del summarizer

La sonda importa `codex_compaction_config` dalla produzione senza modificarlo.
Con il catalogo originale v2, il solo flag `multi_agent_v2=false` lascia sei
funzioni nella namespace `collaboration`. La configurazione attuale del
summarizer le elimina tutte dalla richiesta HTTP reale.

Restano però `functions.exec`, `functions.wait`, `functions.request_user_input`,
`functions.request_user_input_async` e `clock.sleep`: **la delega è disabilitata,
ma l'assenza di tutti gli strumenti non è dimostrata ed è falsa per il payload
osservato**. Lo schema degli strumenti si trova in item `additional_tools`
dell'array `input`, non necessariamente nel campo top-level `tools`.
Le prove sono `http/request-009.json` (prima) e `http/request-010.json` (dopo).

I primi due giri sintetici sono conservati come fallimenti del fixture:
il primo cercava gli strumenti soltanto in `tools`; il secondo non eseguiva
ancora i tool v1 scoperti dentro code mode. I due giri completi successivi
sono riusciti. Nessun fallimento è stato presentato come supporto del provider.

*Session identifiers in these testing notes have been replaced with local labels.*
