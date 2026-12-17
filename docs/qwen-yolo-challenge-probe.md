# Qwen YOLO: fattibilità del challenge seguito da retry autenticato

Documento storico della sonda di fattibilità. La successiva integrazione in
produzione, inclusi `plan` e fallback, è documentata in
[qwen-mcp-followup.md](qwen-mcp-followup.md).

Verifica del 27 settembre 2026, Qwen Code **0.24.1**. **Esito: il protocollo
è fattibile nella sonda isolata. Nessuna modifica al routing, agli hook o al
preflight di produzione è stata introdotta in questo seguito.** `plan` non
è stato aggirato e rimane fuori da questa prova.

Il programma [probe_qwen_yolo_challenge.py](../scripts/probe_qwen_yolo_challenge.py)
avvia una sola CLI reale con `--approval-mode yolo`, due figli nativi
concorrenti, un server MCP reale e un modello scriptato su loopback. Tutte le
home, credenziali e directory sono sintetiche. Il server MCP espone soltanto
un echo locale; non legge dati dell'utente e non invia messaggi reali.

## Protocollo osservato

1. La fixture registra ogni figlio tramite il suo evento nativo `task_started`,
   associando ID, sessione e scope sintetico. Il modello non fornisce identità
   autorevoli e non si correlano nomi, ordine o argomenti delle chiamate.
2. Entrambi chiedono la medesima operazione con argomenti identici. Il loro
   vero `PreToolUse` contiene `agent_id`, `session_id` e `permission_mode: yolo`.
   Il router produce un capability opaco `qc1.<nonce>.<HMAC>`, legato nel
   registro privato a chiamante, sessione, scope, server, tool, digest degli
   argomenti e scadenza. È nello stato **challenge**, non riscattabile.
3. L'hook nega la prima esecuzione. La ragione nativa del diniego contiene il
   challenge e arriva nella successiva richiesta al modello di quel figlio.
   Prima dell'iniezione avversaria del test, ciascun figlio vede soltanto il
   proprio challenge; nessun challenge compare nelle richieste al modello
   del padre.
4. Usando anche la credenziale MCP corretta, il tentativo HTTP `/redeem`
   eseguito prima della validazione riceve un diniego. La credenziale del
   server non può chiamare `/hook`; quella dell'hook non può riscattare.
5. Il modello restituisce il capability nel campo riservato
   `_yaam_challenge_ticket`. Questo campo **non è nello schema pubblicato**:
   il tool annuncia soltanto `value: string`. Qwen conserva il campo nel
   nuovo `PreToolUse` e nella chiamata MCP. Non serve `updatedInput`.
6. Prima si scambiano intenzionalmente i ticket tra i due figli. Entrambi
   sono respinti per mismatch del chiamante nativo. Poi ciascuno riprova il
   proprio: il secondo hook convalida tutti i vincoli, passa allo stato
   **validated** e lascia procedere il normale tool nativo senza rewrite.
7. Il guard MCP separato rimuove il campo riservato, riscatta una sola volta
   il ticket validato e richiama il normale SDK MCP sugli argomenti originali.
   Entrambi gli echo riescono nel proprio scope. Due replay successivi sono
   respinti. I figli terminano; la CLI chiude naturalmente dopo EOF.

La firma autentica il nonce opaco; il legame con l'operazione esatta è tenuto
nel registro fidato del router. Non è un token che consente al modello di
selezionare lo scope. Il dominio e il campo sono distinti dai ticket
`PermissionRequest` di produzione.

## Prove e limiti

La sonda finale ha superato **14 verifiche**, con due challenge, due tentativi
di riscatto anticipato negati, due scambi tra chiamanti negati, due riscatti
legittimi e due replay negati. Sono inoltre passati **11 test** della fixture:
credenziali separate, firma alterata, dominio estraneo, chiamante sconosciuto,
sessione errata o cambiata, argomenti/server/tool diversi, scadenza, revoca
dello scope prima e dopo la validazione, replay e interleaving concorrente.

Il report (file locale `evidence/qwen-yolo-challenge-probe.json`) conserva ricevute e hash
dei log, senza capability o credenziali in chiaro. Il run finale usa il PID
**98708**, uscita **0**, thread raggiunti e gruppo di processo vuoto. Anche i
due run preliminari riusciti sono terminati con codice 0.

Questo prova il trasporto nativo e la macchina a stati necessaria, **non**
l'integrazione con tutti gli MCP YAAM. In produzione servirebbero ancora il
binding agli snapshot reali, la rivalutazione dei grant/archivio/lock al
momento della validazione e del riscatto, credenziali protette dai normali
confini YAAM e limiti alle challenge pendenti. Il modello remoto potrebbe
non seguire il retry: la sonda usa risposte scriptate e non misura tale
affidabilità. Un rifiuto del modello deve restare un fallimento esplicito,
senza bypass o esecuzione della chiamata negata.

Il preflight `yolo`/`plan` e il routing `PermissionRequest` di produzione
restano esattamente quelli della verifica precedente. La sonda non
auto-approva MCP di terzi, non cambia la modalità della CLI e non rende
disponibili operazioni vietate dalla modalità `plan`.

```sh
engine/.venv/bin/python -m unittest tests.test_qwen_challenge_probe
engine/.venv/bin/python scripts/probe_qwen_yolo_challenge.py \
  --output /percorso/nuovo/isolato
```
