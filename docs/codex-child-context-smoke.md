# Contesto del figlio Codex: prova reale del 27 settembre 2026

La sostituzione del contesto implementata da `NativeContextControl` **non è
disponibile sui figli multi-agent v2 della CLI Codex 0.154.0 osservata**. Il
provider rifiuta `thread/revert` sul figlio, prima del turno checkpoint:

```json
{"code":-32600,"message":"direct app-server input is not allowed for multi-agent v2 sub-agents"}
```

Il test non ha simulato risposte del provider e non ha modificato il controller.
Il suo SHA-256 era
`3ae11045cdf60ccd3fcc6e352a0fcdfca0cec44b025873ae4884761a6698ddcd`.

## Riproduzione

```sh
python3 scripts/smoke_codex_child_context.py
```

È un test opt-in con chiamate reali a un account Codex autenticato. Crea una
nuova home del provider, una nuova cartella di lavoro e un solo figlio nativo.
Non legge cronologie utente né collega MCP YAAM ereditati. Usa la credenziale
standard tramite collegamento al solo file di login. Gli hook registrano i
payload della prova e negano strumenti durante un eventuale checkpoint.

La sequenza tenta due sostituzioni sullo stesso UUID, verifica tutte le pagine
di `thread/turns/list` e, in caso di rifiuto senza mutazione, prosegue con le
prove del contesto e controllo del padre. Uscita dello script 1 significa che
le due sostituzioni richieste non sono riuscite; è distinta dall'uscita della
CLI riportata nel JSON. `diagnosticsComplete=true` identifica una prova
conclusa, non un processo lasciato in esecuzione.

## Evidenza finale

Directory: `.cache/codex-child-context-complete`.

| Campo | Valore |
| --- | --- |
| CLI | `codex-cli 0.154.0` |
| Modello / effort | `gpt-6-astra` / `ultra` |
| Sandbox / approvazioni | `danger-full-access` / `never` |
| Unico PID provider | `74441` |
| Padre | `ID-01` |
| Unico figlio | `ID-02` |
| Durata | 31,38 secondi |
| Uscita CLI | 0, senza arresto forzato |
| Uscita script | 1: funzionalità richiesta non disponibile |

Risultati verificati:

- Il figlio ha terminato l'incarico iniziale restituendo
  `OLD_43c2d23b94c34eeda5a66bb7a5b68463`.
- Per ciascuno dei due checkpoint il controller ha eseguito `thread/read`,
  `thread/turns/list` del primo turno e `thread/revert`. Entrambi i revert
  sono stati rifiutati con l'errore sopra. Il controller ha restituito
  `ok=false, contextChanged=false`.
- La cronologia completa di figlio e padre è identica prima e dopo ciascun
  tentativo. Nessun `SUMMARY1` o `SUMMARY2` è stato iniettato: `OLD` non è
  scomparso. **Sostituzioni riuscite: zero.**
- Il padre ha poi ricordato esattamente
  `PARENT_19b6e30cc560493280785f8e4fdc9ad2` senza che il test lo ripetesse nella
  domanda di richiamo.
- Un `followup_task` nativo del padre ha riattivato lo stesso figlio: nuova
  risposta terminale del figlio contenente soltanto il token `OLD`, seguita
  da `YAAM_CONTEXT_CONTROL_OK` del padre. Non è stato creato un sostituto.
- La lettura finale del figlio conserva UUID, padre, modello ed effort,
  `historyMode=paginated` e stato `idle`. PID invariato fino alla chiusura.

`events.jsonl` contiene le risposte RPC e i risultati terminali reali;
`requests.json` le richieste, `hooks.jsonl` le chiamate native,
`control-results.json` gli esiti del controller. `child-before.json`,
`child-after-summary1.json`, `child-after-summary2.json` e i corrispondenti
file `parent-*` permettono il confronto completo. `result.json` contiene
identità, sentinelle, risposte e verifiche conclusive.

Le prove sintetiche esistenti (`python3 -m unittest
tests.test_native_context_control`) passano: 12 test. Non dimostrano però
supporto del provider per questa operazione sui figli reali. La prova
precedente sul thread padre non può essere estesa ai figli: il metadata
nativo del figlio riporta anche `canAcceptDirectInput=false`. Il controller
non deve dichiarare il contesto sostituito né il checkpoint applicato dopo
questo rifiuto. Non sono state modificate implementazione o storage root.

*Session identifiers in these testing notes have been replaced with local labels.*
