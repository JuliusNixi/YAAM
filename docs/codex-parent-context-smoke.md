# Due checkpoint del padre Codex: prova reale positiva

Il 27 settembre 2026 il controller di produzione `NativeContextControl` ha
sostituito due volte il contesto del padre Codex reale, sullo stesso thread e
PID, conservando il controllo del figlio creato prima dei reset. Non sono stati
modificati moduli root né simulate risposte del provider.

## Riproduzione ed evidenze

```sh
python3 scripts/smoke_codex_parent_context.py
```

Il programma usa l'harness condiviso `scripts/smoke_codex_child_context.py`,
crea dati separati e richiede un account Codex autenticato. È una prova opt-in
con chiamate reali. Non apre chat utente né l'istanza YAAM corrente.

Il run verificato si trova in `.cache/codex-parent-context-first`:

| Campo | Valore |
| --- | --- |
| CLI | `codex-cli 0.154.0` |
| Modello / effort | `gpt-6-astra` / `ultra` |
| Sandbox / approvazioni | `danger-full-access` / `never` |
| PID provider unico | `79164` |
| Thread padre invariato | `ID-01` |
| UUID figlio invariato | `ID-02` |
| Durata | 77,17 secondi |
| Sostituzioni confermate | 2 |
| Uscita script / CLI | 0 / 0 |
| Stato finale padre / figlio | `idle` / `idle` |

SHA-256 del controller provato:
`28698e31a0a78c9c618c64966e1e0fe9663a60d8b69d233b22a2195d75dd5382`.

## Verifiche effettive

Il padre ha creato un solo figlio nativo con `fork_turns=none`, che ha terminato
l'incarico iniziale restituendo `OLD_b7493fb550be4451a51eb05dfbd55c89`.
Il padre possedeva inoltre un token privato `PARENT_*` presente soltanto nella
propria richiesta iniziale.

Per ciascun checkpoint è stato chiamato direttamente il controller con
`reason=compaction` e `holdUntilCommit=true`. La sequenza reale è stata
`thread/read`, prima pagina di `thread/turns/list`, `thread/revert`,
`turn/start`, tentativo di `turn/interrupt`, notifica terminale e verifica
dell'esatto `userMessage` persistito. Il test ha verificato anche il lock
mantenuto fino alla consegna del `contextToken` e il suo rilascio esplicito.

| Cronologia completa del padre | OLD | PARENT | SUMMARY1 | SUMMARY2 |
| --- | --- | --- | --- | --- |
| Dopo primo checkpoint | assente | assente | presente | assente |
| Dopo secondo checkpoint | assente | assente | assente | presente |

Le domande di richiamo non contenevano i valori delle sentinelle. Risposte
effettive del padre:

- Dopo il primo reset: `SUMMARY1_bce5d64fa6514798b0a295e748c0fac4`.
- Dopo il secondo reset: `SUMMARY2_4890a61a42d741d7b27c0fc1b3e765af`.

La cronologia del figlio è rimasta identica prima e dopo entrambi i reset del
padre. Al termine il padre ha eseguito un solo `followup_task` sul percorso
originale `/root/verifica_contesto`; lo stesso UUID ha prodotto un nuovo
risultato terminale contenente il proprio `OLD`. Il padre ha concluso con
`YAAM_CONTEXT_CONTROL_OK`. Modello, effort, relazione padre/figlio e PID sono
rimasti invariati; non è stato creato un figlio sostitutivo.

## Rifiuti e limiti osservati

Entrambi i tentativi di interruzione sono arrivati prima dell'attivazione
effettiva del turno e hanno ricevuto `-32600`, `no active turn to interrupt`.
I checkpoint **non sono stati interrotti**: entrambi sono terminati normalmente
con `Ricevuto.` dopo 6,84 e 7,11 secondi. Il controller ha aspettato le notifiche
terminali e verificato l'input esatto prima di dichiarare successo. La prova
conferma la sostituzione effettiva, non la riuscita dell'interruzione immediata.

Il campo metadata `thread.preview` conserva ancora la richiesta originaria e
quindi la sentinella OLD. La rimozione verificata riguarda i turni del contesto
attivo e il contesto usato dal modello; non equivale a cancellare ogni traccia
del provider, i metadati di anteprima o le precedenti registrazioni su disco.
Il successivo followup restituisce legittimamente OLD dal contesto indipendente
del figlio, dopo le due verifiche di rimozione nel padre.

`result.json` registra identità, token, esiti del controller, risposte e codici
di uscita. `audit.json`, derivato esclusivamente dal wire log del run, collega
ogni rifiuto alla richiesta RPC e documenta i due risultati terminali checkpoint.
`events.jsonl`, `requests.json`, `hooks.jsonl`, `control-results.json` e i file
`parent-before.json`, `parent-after-summary*.json`, `child-before.json` e
`child-after-summary*.json` conservano l'evidenza completa. Gli hook confermano
esattamente uno spawn e un followup. Nessun processo del gruppo 79164 è rimasto
attivo dopo la chiusura.

I 12 test sintetici `tests.test_native_context_control` passano. La prova reale
positiva sul padre rimane distinta dal rifiuto reale già documentato per i
figli multi-agent v2 in `codex-child-context-smoke.md`.

## Riesecuzione sui controlli finali di recupero

Dopo l'aggiunta delle barriere in caso di reset, commit o rilascio fallito,
il padre ha ripetuto lo smoke in `.cache/codex-parent-context-final`:

- SHA-256 controller `c35499d2c1bd7c44cb12e6bee8ca5dce8938898c60d913f7f375b9623240dc11`.
- PID unico `11654`, padre `ID-03`.
- Figlio originale `ID-04`, riattivato dopo i reset.
- Due sostituzioni e due release confermati, due letture della cronologia
  verificate, risposte del modello contenenti solo il rispettivo SUMMARY.
- `success=true`, `samePidAndChild=true`, CLI/script usciti 0 in 79,05 secondi.

I 18 test finali del controller coprono anche terminali fuori ordine,
timeout con strumenti ancora bloccati, recupero dopo reset fallito, abort
del commit e rifiuto anticipato dei thread legacy non verificati.

*Session identifiers in these testing notes have been replaced with local labels.*
