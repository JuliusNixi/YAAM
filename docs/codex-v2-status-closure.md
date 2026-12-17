# Chiusura nativa Codex v2 e bridge MCP

Verifica locale del 2026-09-27; nessuna nuova sonda remota, nessuna lettura o modifica dei dati della chat attiva, nessun riavvio YAAM.

## Causa riprodotta

`CodexProtocol.notification(rawResponseItem/completed)` inoltrava i record solo alla cattura dell'assegnazione. Le coppie native `function_call` / `function_call_output` di `collaboration.list_agents` e `collaboration.interrupt_agent` non aggiornavano il figlio. Inoltre `SubagentHub.native_activity` trattava ogni `interacted` come nuova esecuzione: anche un'interruzione senza effetto poteva riaprire un figlio concluso; le due fasi dello stesso evento potevano ripetere questa transizione.

Il bridge MCP legge lo stato vivo del figlio e rifiuta correttamente `report(... result_summary=...)` e `resolve` quando è `running`. Il difetto è a monte del guard, che resta invariato. Una risposta `previous_status=running` non dimostra che l'interruzione sia riuscita; il timeout di `stop_subagent` non viene convertito in successo.

La prima correzione era incompleta: i 144 test precedenti coprivano varianti con `status` stringa, ma il parser ometteva `agent_name` e `agent_status`. La revisione ha fornito questo formato nativo effettivo, ora riprodotto fedelmente nella fixture:

```json
{"agents":[{"agent_name":"/root/input_codex_verificabile","agent_status":{"completed":"testo finale"}}]}
```

Lo stato attivo arriva anche come `agent_status: "running"`; `interrupt_agent.previous_status` può essere un oggetto tagged. La nuova normalizzazione legge soltanto una stringa di stato nota o l'unica chiave di un oggetto tagged con payload testo/null. Non interpreta né copia il testo finale. Oggetti ambigui, annidati o con payload di tipo errato vengono ignorati.

## Correzione

`engine/codex_agent_status.py`, richiamato dal protocollo Codex:

- correla esclusivamente chiamate grezze del namespace `collaboration`, thread padre e `call_id` esatto; gli output devono essere JSON strutturato;
- correla `list_agents.agents[].agent_name` e applica `agent_status` stringa/tagged, conservando compatibilità con le precedenti chiavi di identità e `status`; identità e stati presenti insieme devono concordare;
- per `interrupt_agent` accetta solo `previous_status` terminale, stringa/tagged, mantenendo lo stesso controllo sulle revisioni;
- ignora attività duplicate; `interacted` riapre il figlio soltanto se associato all'esatta `followup_task`, oppure quando arriva un nuovo `turn/started` del figlio;
- invalida le osservazioni precedenti a un nuovo incarico o a una transizione terminale, impedendo a un vecchio esito di chiudere il seguito o a un vecchio `running` di riaprire il figlio concluso;
- marca le terminazioni native confermate e ignora `turn/completed` riferiti a un turno precedente; uno stato di turno sconosciuto non significa successo;
- rifiuta ID nativi ritirati, identità ambigue, namespace/thread estranei, output senza chiamata, errori e prosa generata.

Le tre regressioni v1 segnalate erano fixture prive di associazione esplicita `senderThreadId`/`receiverThreadIds`. Sono state aggiornate al contratto verificato: nessun figlio temporaneo con ID della chiamata, e metadati assegnati solo dopo l'associazione nativa al UUID.

## Verifica

`engine/.venv/bin/python -m unittest` sui nove moduli elencati nell'evidenza aggiornata: **151 test passati in 25,347 s**, inclusi **20 casi del parser di stato (7 aggiunti per questa revisione)**, bridge MCP stdio reale, controlli e reset nativi, scope conversazioni. Prima della correzione le nuove fixture riproducono quattro fallimenti, registrati in `.cache/codex-status-tagged-before.log`.

Log finale: `.cache/codex-status-tagged-final.log`. Processo test **23103**, exit **0**, gruppo processi verificato assente. Ricevuta e hash aggiornati: `docs/evidence/codex-v2-status-tagged.json`. Il precedente `docs/evidence/codex-v2-status-closure.json` resta la ricevuta storica del primo giro.

Le fixture del formato tagged riproducono l'esito nativo fornito nella revisione; questa verifica non pretende di aver rieseguito `list_agents` sulla chat corrente. La correzione riguarda i nuovi processi che caricano i sorgenti: lo stato del processo YAAM già attivo non è stato aggiornato retroattivamente. Le precedenti evidenze remote v1 e il primo giro da 144 test restano storici e non costituiscono prova del supporto al formato tagged.
