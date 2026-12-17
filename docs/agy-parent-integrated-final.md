# Reset del padre AGY: integrazione e recupero

28 settembre 2026. Il percorso positivo è integrato nelle **nuove sessioni live scoped POSIX**: `antigravity.py` seleziona `AGYTUIProcess` senza flag sperimentali. Sessioni stream-json già avviate e sistemi non POSIX rifiutano questo reset con motivo esplicito. Non vengono migrate istanze attive. Qwen resta invariato in questa continuazione.

Il trasporto avvia una sola CLI installata e usa la sua PTY, gli hook pubblici, `/rewind` e il suo editor esterno pubblico (`Ctrl+G`) per cancellare esattamente la bozza riproposta. Non scrive database nativi, non usa endpoint privati e non sostituisce il PID durante un reset live. Gli import POSIX sono differiti; retry ordinari mantengono il trasporto selezionato. Il parser VT ha limiti espliciti e rende osservabili EOF ed errori.

## Transazione

`agy_parent_context.prepare/start/consume/pump/release/bootstrap` è collegato a `NativeContextControl`. Prima di qualsiasi kill:

1. Richiede l’ultima esecuzione nativa idle di padre e figli, correlata agli UUID e allo spawn originario; una nuova invocazione invalida lo Stop precedente anche se il transcript non è ancora cresciuto.
2. Legge il JSONL nativo integrale dall’origine, ne verifica forma, sequenza e hash e lo salva nella sottochat del figlio. Le copie, gli stage e il journal sono privati all’host. Lo snapshot originale completo resta nel journal; nel prompt entra soltanto il suo hash.
3. Persiste la proposta `checkpointChat`, tutti i figli e i rispettivi snapshot prima del primo ritiro. I figli già archiviati o inclusi nei `dismissedSubagents` proposti vengono ritirati ma non ricreati; gli alias vengono mantenuti come ritirati anche dopo commit.

Dopo il kill nativo confermato di ogni esecuzione originale, il padre esegue rewind nello stesso PID. Il nuovo UUID è accettato soltanto con attestazione host del **primo input unico, esatto**, token della transazione e successivo terminale. Un vecchio ID, la semplice presenza del checkpoint in una history più ampia o lo Stop tardivo di un figlio non possono confermare il reset.

Ogni figlio viene ricreato con la sua definizione privata nativa originale, `invoke_subagent`, history integrale serializzata e controller delle generazioni esistente. Non vengono usate definizioni builtin `self`. Il nuovo figlio conserva logical ID, configurazione e grant originali, mentre gli UUID nativi precedenti diventano ritirati. L’attivazione di tutti i figli è atomica nel journal dopo il commit host; la barriera blocca code e tool nelle fasi intermedie. Stato logico e risoluzione vengono preservati e `native_terminated` viene azzerato per la nuova esecuzione.

## Recupero e salvataggio host

Errori dopo il primo kill, dopo il checkpoint, al commit del journal o durante abort mantengono copie e barriera. Il retry nello stesso processo riprende la transazione salvata, senza riabilitare vecchi ID. Release e abort rispondono al `controlId` dell’operazione corrente.

Se l’utente ferma il processo o questo termina, una normale nuova sessione può recuperare dal journal soltanto dopo aver attestato la morte del precedente proprietario. Ricrea padre e figli dalle copie originali. Il nuovo evento privato `context_recovery_prepared` **non rilascia nulla**: `live-chat-runner.js` attende `chatStorage.recoverNativeCheckpoint`, che ricontrolla il journal autorevole, salva il checkpoint conservando i nuovi messaggi già persistiti e protegge da successivi autosave obsoleti. Solo dopo invia `release`; un errore di scrittura invia `abort` e mantiene il blocco. La UI riceve i metadati recuperati. Non sono state introdotte nuove API renderer per autorizzare il commit.

Il primo messaggio utente successivo viene ricostruito esclusivamente da `sourceText`, riferimenti correnti degli allegati, scope e metadati correnti. Il vecchio `prompt` ricostruito con l’intera history non viene reinviato. Una sentinella presente soltanto in quel vecchio prompt resta assente da tutte le richieste modello della prova di riapertura.

## Evidenze

Tutte le CLI sono quelle installate, con profili sintetici e progetti separati dentro il repository; il solo endpoint Gemini è una fixture loopback. Nessuna inferenza remota o capacità cognitiva viene rivendicata.

- `agy-parent-engine-16`: due figli, due reset, recupero dopo primo kill, 94 controlli dell’audit originario superati. Un figlio è già risolto/completed e l’altro waiting.
- `agy-parent-engine-18`, `19`, `20`: recupero rispettivamente dopo checkpoint, errore commit e abort; per ogni ciclo sono conservati ricevuta nativa di `send_message`, nuovo turno e terminale del figlio, MCP con metadati del nuovo padre e grant aggiunto successivamente al solo padre negato al figlio.
- `agy-parent-engine-22` e `23`: vera chiusura e riapertura dopo primo kill, due figli e due cicli. Il salvataggio usa la funzione di storage di produzione; una pausa prima dell’ACK attesta l’assenza di inferenze del nuovo messaggio. `23` aggiunge timestamp di avvio/uscita dei processi e audit della loro sequenza.
- `agy-parent-engine-25`: due figli e due reset live sui sorgenti registrati in `engine-source-hashes.jsonl`; 94/95 controlli dell’audit superati, unico negativo l’uscita spontanea nel teardown forzato. Il precedente `24` ha rilevato una corsa durante la sostituzione atomica del journal: l’inode appena aperto poteva risultare già scollegato. La lettura ora riapre e riverifica il file corrente; hardlink, FIFO e symlink restano vietati. La fixture negativa conserva il journal e le copie per recovery.
- **`agy-parent-engine-26`** attraversa la riapertura con il **pool, runner live, storage, engine e CLI reali insieme**. `probe_agy_host_reopen.cjs` cambia soltanto il launcher dell’engine per installare gli osservatori; non sostituisce i controlli nativi. La latch di prova trattiene il salvataggio host e dimostra assenza di release/inferenza utente; il runner di produzione invia autonomamente l’ACK solo dopo lo storage. Due figli, due cicli, 97/98 controlli superati; resta negativo soltanto il codice di uscita spontanea nel teardown forzato. Gli hash Python sono registrati a ogni avvio dell’engine.
- La memoria contiene l’ID univoco di un task creato e cancellato via MCP nella generazione originale. Non compare nei finali e non può essere ottenuto nuovamente da `list_tasks`. È presente nel prompt ricreato prima delle nuove chiamate MCP.
- `docs/evidence/agy-tui-permission-final.json`: 32 controlli su comando e modifica file allow/deny, diniego MCP del figlio attraverso il pannello nativo, follow-up riuscito nello stesso PID, nessuna esecuzione del tool negato e nessun residuo. Anche la precedenza dei dinieghi obbligatori è stata provata nativamente con observer prima e dopo il gate (`agy-tui-boundary-before-1` / `after-1`).

Le prove conservano anche i risultati negativi. Gli audit `18`, `20`, `23`, `25` e `26` registrano la mancata uscita spontanea di una o più CLI (`-9` nel teardown forzato); i relativi controlli di uscita normale restano **falsi**. Il processo/gruppo è stato atteso e l’audit indipendente non trova residui. Questo non viene presentato come uscita normale né come sostituzione del PID durante i cicli.

Regressioni pertinenti concluse in `.cache/agy-parent-final-python.log` (87 Python, inclusi i 14 del parser VT), `.cache/agy-parent-final-regressions.log` (72 Python) e `.cache/agy-parent-final-node.log` (68 Node). Coprono ACK dopo storage, abort su errore host, autosave obsoleto, checkpoint discordante/history modificata, preflight, permessi, correlazione e generazioni. I 10 casi delle fixture provider/retry distinguono TUI e JSON. Le prove child-only live/offline e le suite complessive vengono verificate separatamente sul ramo condiviso; questo documento non anticipa il loro esito.

Ulteriori regressioni concluse: `.cache/agy-parent-final-boundaries.log` (76 Python sui confini, routing eventi, permessi, retry e Stop) e `.cache/agy-parent-final-ipc.log` (5 Node, inclusa la revoca del callback host al cambio progetto e il passaggio effettivo attraverso il pool di produzione). I quattro precedenti casi recovery sono ripetuti in quest’ultimo gruppo. Manifest finale: `docs/evidence/agy-parent-integrated-final.json`.

## Limiti espliciti

- Sono supportati transcript nativi testuali completi con i tipi e campi verificati. Media, allegati binari, output offloaded/troncati, gap, tipi sconosciuti e compattazione nativa rilevata vengono rifiutati prima della mutazione. Immagini e output grandi sono stati provati contro la CLI; il riconoscimento di una riga di compattazione è testato anche localmente, ma non viene rivendicata una prova riuscita di autocompattazione nativa.
- Limiti dichiarati: file nativo 8 MiB; import per figlio più definizione 64 KiB; checkpoint padre più tutti gli import 192 KiB. Sono guardie conservative, non stime native di capacità. Non si usa il `countTokens=10` sintetico come attestazione. Eventuali errori dopo la mutazione restano transazioni recuperabili.
- L’envelope cresce a ogni ricambio e i prompt integrali dei figli entrano anche negli argomenti di creazione del padre; il limite aggregato controlla questa crescita prima dei kill. Nessun fallback a riassunto o troncamento.
- I ruoli, contenuti, tool e risultati originali sono conservati come dati storici JSONL. Gli ID dei vecchi frame tool non sono esportati dal provider; il framing eseguibile e il sistema del nuovo figlio sono nuovi e nativi. Non si dichiara identità byte per byte dell’intero contesto protocollo precedente.
- Le approvazioni native non riconoscibili o ambigue producono errore esplicito senza inviare tasti di consenso. Sono provati i pannelli correnti di MCP, comando, creazione e modifica file e il diniego MCP di un figlio; non viene rivendicata compatibilità con ogni futura variante TUI.

I precedenti rapporti sulle sole sonde `/rewind`, hook PreInvocation e fork autonomo restano validi come prove negative di quelle strategie; questa integrazione usa ritiro nativo e nuove generazioni complete, non quelle strategie.
