# AGY: due rewind con nuove generazioni e transcript integrale serializzato

La variante è **fattibile per tutti i contenuti esportati dal transcript nativo**: due cicli reali `kill → idle → /rewind → checkpoint → invoke_subagent`, nello stesso processo CLI, producono veri figli del nuovo padre. La cronologia proviene dal file nativo `transcript_full.jsonl` e viene trasferita integralmente come stringa JSON nel `Prompt`, senza riassunti e senza recuperarla dall'endpoint modello della fixture.

Non è una certificazione del contesto originario completo: l'export omette metadati dei frame, incluso l'ID delle chiamate tool. La prova non implementa un adattatore di produzione e non certifica la continuità dei grant YAAM.

## Prova terminale

Fixture principale: `.cache/parent-reset-native-review/agy-serialized-child-history-2`. CLI installata AGY 1.2.12, PID **42501** per entrambi i rewind; MCP PID **42503**, unico per tutte le generazioni. Driver e CLI terminati con codice 0; nessun residuo nel controllo indipendente dei PID e del gruppo di processo.

| Generazione | Padre nativo | Figlio nativo |
| --- | --- | --- |
| 0 | `ID-01` | `ID-02` |
| 1 | `ID-03` | `ID-04` |
| 2 | `ID-05` | `ID-06` |

In ogni generazione il padre crea il figlio con `invoke_subagent` (`TypeName=self`, `Model=inherit`, `Workspace=inherit`), lo elenca con `manage_subagents list`, lo riattiva con `send_message`, ne attende `Stop.fullyIdle`, poi esegue `manage_subagents kill`. La ricevuta conferma il kill di un figlio e dei discendenti; il padre raggiunge a sua volta `Stop.fullyIdle`. Solo dopo queste ricevute si passa al rewind. Anche il figlio finale è stato chiuso nativamente prima di terminare la CLI.

Il rewind seleziona il primo messaggio della TUI. Il testo riproposto nella bozza viene cancellato e sostituito dal checkpoint. La prima richiesta principale del nuovo padre contiene una sola entry, con il checkpoint esatto. Nelle **47 richieste registrate**, nessun vecchio padre torna a inferire dopo il proprio reset; nessun successivo input contiene i vecchi prompt del padre. Gli hook sono solamente osservatori e confermano l'assenza di nuovi `PreInvocation` dei padri ritirati nel periodo osservato. Non viene usato un arresto da hook né un endpoint di controllo privato.

## Provenienza e completezza dei contenuti

Il driver legge il file indicato dagli artefatti nativi del figlio, dopo il suo idle e kill. Copia tutti i byte e registra percorso, UUID, SHA256, numero di righe e dimensione. Il primo export ha **8 righe / 2635 byte**, il secondo **8 righe / 6398 byte**. Quest'ultimo contiene anche, nel primo messaggio, l'intero export precedente. La terza generazione accumula 8 righe / 13314 byte: nulla viene compattato.

Il `Prompt` contiene un envelope con `transcript_jsonl`: decodificandolo si ottengono esattamente gli stessi byte del file nativo. La richiesta modello del nuovo figlio contiene esattamente quel prompt. Il confronto di ogni generazione con il traffico modello conserva, in ordine, tutti i testi, tutti i nomi/argomenti delle chiamate e tutti gli output dei tool. Anche i chunk nativi concatenati coincidono byte per byte con l'export. Si conservano le risposte finali e i messaggi di riattivazione, non solo il primo incarico.

Il dettaglio iniziale `UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42`, con ulteriori righe Unicode e JSON, compare soltanto nei risultati MCP della generazione 0; non compare nei finali dei figli. Il server assegna ricevute differenti alle generazioni 1 e 2 e non restituisce loro il vecchio valore. **Entrambi i nuovi figli ricevono il dettaglio nel primo input, prima della nuova chiamata MCP**, attraverso il transcript importato. Le risposte `MEMORY_PRESENT` sono esiti deterministici della fixture che ispeziona l'input ricevuto: dimostrano il trasporto, non una valutazione cognitiva di un modello remoto.

## Identità, controlli e limiti

Tutte le nuove generazioni sono figli autentici: `manage_subagents list` le riporta come figlio diretto; `send_message` ha una ricevuta positiva e provoca nuove richieste del destinatario. Ogni chiamata MCP contiene il nuovo `conversation_id` e il `parent_conversation_id` corretto. Il prompt di sistema mantiene `<subagent_reminder>` e coincide con quello originale dopo la sola sostituzione degli UUID padre/figlio e del percorso artefatti derivato. Tool schema, `generationConfig` e percorso del modello principale coincidono. Nessun flag cambia modello o effort. La TUI richiede sei approvazioni MCP separate, concesse una alla volta; non vengono impostate autorizzazioni permanenti.

Restano limiti espliciti:

- Il JSONL **non esporta gli ID Gemini `functionCall`/`functionResponse`**, il prompt di sistema né i frame completi. Due ID per generazione sono presenti nel database SQLite nativo, dentro payload binari, ma assenti dal transcript. Il database della sola fixture è stato aperto in lettura per attestarlo; non è stato decodificato o usato come import privato. Se il requisito esige anche quegli ID come dati storici, questa prova lascia quel punto aperto.
- I messaggi originali vengono conservati come dati testuali, non nelle precedenti posizioni/ruoli del protocollo modello. Il sistema del nuovo figlio è nativo e aggiornato al nuovo padre. Non viene dichiarata equivalenza byte per byte dell'intero contesto modello.
- Sono verificati un figlio, testo e tool MCP, due reset e una cronologia piccola. Non sono verificati allegati, immagini, reasoning esportabile, log già compattati, grandi output, figli annidati o una catena di molti reset. Il driver rifiuta righe incomplete; una produzione deve anche verificare di possedere la storia dall'origine prima di ritirare qualsiasi figlio.
- Le impostazioni e il server MCP della fixture restano invariati. Il collegamento fra nuova generazione nativa, identità logica e grant reali YAAM richiede l'integrazione separata del controller delle generazioni; qui non è stato modificato o simulato.
- Il trasferimento literal tramite argomento di `invoke_subagent` introduce anche nel nuovo padre quel transcript del figlio. È un costo di contesto da misurare per l'adattatore, pur non riportando i vecchi messaggi propri del padre.

La fixture preliminare `agy-serialized-child-history-1` aveva ricevute MCP costanti; è conservata con lo script effettivamente eseguito. L'esecuzione 2 la sostituisce come prova principale con ricevute diverse e selezione esatta dei nuovi messaggi, distinguendoli dalle stringhe annidate nella storia serializzata.

## Riproduzione e artefatti

Script dedicati: `scripts/probe_agy_serialized_child_history.py` e `scripts/audit_agy_serialized_child_history.py`. Il primo richiede una PTY e comandi JSON per la TUI; `report.json` contiene esattamente la sequenza eseguita. Il profilo sintetico usa opt-out della raccolta dati facoltativa e trust del solo progetto di prova; nessun file di login/configurazione utente è stato letto o copiato.

L'audit si esegue con:

```sh
python3 scripts/audit_agy_serialized_child_history.py .cache/parent-reset-native-review/agy-serialized-child-history-2
```

Esito: **70 controlli superati**; le omissioni restano campi esplicitamente falsi (`exactOriginalModelContextPreserved`, `nativeFrameIdsTransferred`, `yaamProductionGrantContinuityVerified`), non successi impliciti. Hash e riferimenti in `docs/evidence/agy-serialized-child-history-followup.json`. Nessun sorgente di produzione o file comune è stato modificato.

Comandi nativi documentati: [subagenti](https://antigravity.google/docs/subagents/), [conversazioni CLI](https://antigravity.google/docs/cli/conversations/), [riferimento CLI](https://antigravity.google/docs/cli/reference/), [hook](https://antigravity.google/docs/hooks/). La fattibilità riportata qui deriva dalle ricevute native e dalle richieste della prova, non da una promessa del modello.

*Session identifiers in these testing notes have been replaced with local labels.*
