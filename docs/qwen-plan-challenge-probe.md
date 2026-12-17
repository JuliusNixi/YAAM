# Qwen plan: verifica preliminare del challenge

La CLI Qwen 0.24.1 ha superato 14 controlli con due figli nativi concorrenti,
senza cambiare la modalità `plan`. La sonda usa un modello locale
deterministico e autorizza soltanto il proprio MCP sintetico `scope_echo`,
come l'iniezione YAAM autorizza gli strumenti dei server di sistema.
Le due conferme SDK di creazione dell'agente sono risposte dalla fixture;
non viene aggiunta un'autorizzazione permanente al tool `agent`.

Il diniego PreToolUse recapita il challenge al chiamante. Il retry con il
capability corretto passa dopo la validazione del nuovo hook; scambi fra
figli, riscatto anticipato e replay sono negati. Il campo riservato arriva
intatto pur essendo assente dallo schema del tool. CLI PID 99997 uscita 0,
thread conclusi e gruppo di processo vuoto.

Evidenza con hash (file locale `evidence/qwen-plan-challenge-probe.json`). Fixture:
`.cache/plan-challenge-probe.py`, derivata dalla sonda yolo con modalità plan,
allowlist del solo echo e gestione delle conferme native di spawn.

Il [permission flow ufficiale](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/core/src/core/permissionFlow.ts)
esenta le conferme di tipo `info` dal blocco plan; lo
[scheduler](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/core/src/core/coreToolScheduler.ts)
esegue inoltre gli strumenti già autorizzati dalle regole prima del blocco
degli strumenti che richiedono conferma. Questi percorsi spiegano il
risultato osservato; non autorizzano a estendere indiscriminatamente la
allowlist a shell, file o MCP di terzi.

Questa sonda non modifica la produzione e non prova da sola il contratto
YAAM completo. L'integrazione deve verificare server reali, snapshot,
revoca, archivio e blocco dei checkpoint, conservando i dinieghi nativi
di scrittura della modalità plan. Il modello remoto deve seguire il retry;
in caso contrario la chiamata rimane non eseguita.
