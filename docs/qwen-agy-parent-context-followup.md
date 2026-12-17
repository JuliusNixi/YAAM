# Reset del contesto padre Qwen e Antigravity

Verifica del 27 settembre 2026: Qwen 0.24.1, Antigravity 1.2.12.

Qwen dispone di una via nativa utilizzabile: ACP `rewindSession`. È ora il
trasporto predefinito delle nuove sessioni live YAAM con scope autentico,
selezionato in `engine/qwen.py`. Non richiede flag aggiuntivi dell’utente,
un secondo processo o modifiche alla CLI installata. Le precedenti sessioni
stream-json conservano il rifiuto del reset dopo la creazione di un figlio:
non vengono migrate o interrotte automaticamente.

Il requisito per Antigravity **rimane incompleto**: nessuna nuova prova
attesta l'eliminazione del contesto padre conservando PID e figli.
Il [seguito sulle prove TUI](agy-parent-context-tui-followup.md) dimostra che
`/rewind` e `/clear` cambiano conversazione, mentre il vecchio padre resta
riattivabile con tutta la sua history.

## Qwen: protocollo e raccordo

`engine/qwen_acp_transport.py` avvia l’eseguibile installato con `--acp`,
conservando modello, permessi, registrazione, hook e MCP. Usa lo stesso
`JSONLineProcess` e lo stesso PID. La modalità osservata nella risposta
nativa `session/new` deve coincidere con quella selezionata; una discrepanza
produce errore. L’approvazione host può scegliere solo un’opzione nativa
`allow_once` che non cambi modalità. Gli ID del chiamante, del tool e del
figlio continuano a provenire dal provider; i controlli MCP restano attivi.

Il marker è `state["qwen_context"]["transport"] == "acp"`.
`engine/qwen_context_control.py` delega `prepare`, `start` e `consume` al
modulo `engine/qwen_acp_parent_context.py` quando il marker è presente.
Il controller comune `engine/native_context_control.py` non è stato modificato
in questo sottocompito: lock e commit esistenti sono sufficienti.
Non occorrono altre deleghe ACP al coordinatore.

Il reset richiede il padre inattivo; i figli possono esistere o essere attivi.
Il controller mantiene il blocco dei messaggi e dei tool padre e invia:

1. `rewindSession(sessionId, targetTurnIndex=0, rewindFiles=false)`, verificando
   successo, indice e assenza di modifiche ai file;
2. `qwen/session/loadUpdates`, che deve restituire la history vuota;
3. `session/prompt` con il checkpoint esatto, poi arresto nativo alla prima
   attività del modello, con tool comunque vietati;
4. un secondo `qwen/session/loadUpdates`: unico input utente uguale al
   checkpoint, record nativo attribuito e replay completo;
5. ricevuta con `nativeRecordId`; il blocco rimane fino al commit host.

Il testo verificato include gli envelope di scope e istruzioni che il
controller comune aggiunge al checkpoint. Non è sostituito da un riassunto
generato dal modello. Ricevute mancanti, parziali, non attribuite o
cancellazioni estranee non attestano successo. Una mutazione incerta conserva
il blocco per recupero. Un rifiuto nativo `session_busy` prima della prima
mutazione non lo richiede; lo stesso rifiuto durante un recupero non sblocca
una precedente mutazione incerta.

ACP propone turni automatici alla fine dei figli. YAAM ne differisce
l’ammissione con la risposta nativa `accepted=false`, perché gestisce già
le notifiche autenticate nella propria coda. Solo la risposta correlata a
`session/prompt` finalizza il turno; `_qwencode/end_turn` non finalizza il
turno utente. Solo `background_task_completed` pubblica il terminale del
figlio. Le domande usano l’interazione host esistente, traducendo la risposta
nelle chiavi numeriche native Qwen. Replay con content, metadata, transcript
o ricevute non-dict producono recupero esplicito, senza eccezioni non gestite.
I frammenti di testo sono riconciliati
come snapshot dello stesso messaggio, senza ripetizioni al terminale.

## Prove e limiti

Dati, account, profili e risposte modello delle sonde Qwen e delle prime
sonde AGY descritte qui sono sintetici e locali. Il seguito TUI AGY include
anche una nuova invocazione ordinaria con login gestito autonomamente dalla
CLI, documentata separatamente senza accesso ai file dell'account.
CLI, hook, engine, router e server MCP sono reali. Le prove non misurano un
servizio modello esterno. Nessuna istanza YAAM attiva è stata fermata. Le
sonde di contesto non scelgono modelli o effort diversi; il modello osservato
nella sonda ACP diretta è `qwen3.7-max`. Le sonde MCP preesistenti usano il
loro modello loopback sintetico dichiarato.

Ricevute, hash e audit finale dei processi:
`evidence/qwen-agy-parent-context-followup.json` (locale).
Log grezzi: `.cache/parent-reset-native-review/`. Ogni directory nominata sotto
contiene `report.json`, richieste e ricevute native. I tentativi preliminari
falliti sono conservati separatamente e non contati come successi.

- `qwen-acp-active-final-2`: 20 controlli riusciti. Due reset con un figlio
  realmente sospeso nella richiesta al modello, stesso PID 49218 e sessione.
  Successiva ripresa del medesimo figlio con la sua memoria. Checkpoint
  multilinea Unicode confrontati esattamente. Uscita nativa 0.
- `qwen-acp-context-engine-questions-3`: 15 controlli riusciti sull’engine
  completo. Due reset, stesso PID 73923, figlio preesistente ripreso,
  MCP `list_tasks` prima e dopo, blocco tool e messaggi fino al commit,
  domanda effettivamente risposta e followup accodato una sola volta.
- `qwen-acp-context-engine-tool-race`: 13 controlli riusciti in auto-edit,
  PID 82165. Il cancel ACP è ritardato dalla sonda: il vero hook blocca
  comunque il tool di scrittura durante il checkpoint. Figlio e MCP conservati.
- `qwen-acp-engine-yolo-final`: 15 controlli riusciti, inclusi due figli concorrenti,
  task separati, letture padre/fratello negate, replay e chiamante estraneo
  negati, tre soli messaggi autorizzati, PID 79290.
- `qwen-acp-engine-plan-2`: 22 controlli riusciti. Modalità plan osservata
  invariata; scritture e messaggi esterni negati nativamente al padre e ai
  figli, nessuna consegna esterna né approvazione aggiuntiva dei tool di
  sistema. La fixture verifica i distinti testi nativi dei dinieghi ACP del
  padre e dei figli.
- `qwen-acp-engine-no-retry-final`: 6 controlli riusciti. Autenticazione incompleta
  produce errore, nessuna redemption MCP o creazione di figli.
- Suite Python mirata: **139 test passati**, con `engine/.venv/bin/python`.
  Include trasporto ACP, reset sincrono e controller comune, permessi,
  domande, MCP, pipeline Qwen precedente e regressioni dei terminali.
- Suite Node `tests/new-provider-stack.test.js`: **4/4**. Peer Qwen aggiornato
  ad ACP; restano verificati PID unico, contesto, coda idle e interrupt attivo.
  Il peer AGY è invariato.

Le sonde engine terminano l’engine con 0 (1 nel caso negativo previsto).
Il teardown esistente di `JSONLineProcess` termina la CLI con -9: non viene
presentato come uscita nativa 0. I report delle prove riuscite attestano gruppi
vuoti e thread conclusi. Tutti i processi di prova avviati sono stati attesi.

## Alternative esaminate e blocco AGY

Nel [sorgente Qwen fissato alla revisione esaminata](https://github.com/QwenLM/qwen-code/blob/e443e2d2384e3ba61d783bd96a265082298f4fe8/packages/cli/src/acp-integration/acpAgent.ts),
`rewindSession` modifica la history senza svuotare il task manager.
`restoreSessionHistory` offre un setter in memoria, ma non la stessa
persistenza verificabile: non è il percorso adottato. Non serve una fork
locale o un’estensione della CLI; una fork sarebbe possibile ma aggiungerebbe
manutenzione e codice provider da distribuire.

`/compress` accetta istruzioni personalizzate, ma genera un riassunto tramite
modello e ripristina contesto ausiliario; `/compress-fast` riduce gli output
dei tool. Non equivalgono a un checkpoint esatto imposto dall’host.
La [documentazione Qwen dei comandi](https://qwenlm.github.io/qwen-code-docs/en/users/features/commands/)
e il sorgente sono stati esaminati senza ripetere `/clear` con figli.

Per AGY la nuova sonda `/compact` attraversa quattro turni nello stesso
processo 33382: il comando arriva al modello come input ordinario e il marker
precedente resta presente nei turni successivi. Non è un reset.
La prima sonda PTY 34864 si ferma sull’onboarding: non è prova di `/rewind`
interattivo riuscito o fallito. La checkbox era il consenso facoltativo alla
raccolta dei dati, non una distinta accettazione obbligatoria dei termini;
il [seguito TUI](agy-parent-context-tui-followup.md) corregge questa precedente
interpretazione e completa la prova deselezionando la checkbox. Entrambe
le sonde preliminari escono con 0 e senza residui. La [reference AGY](https://antigravity.google/docs/cli/reference/)
e la [documentazione headless](https://antigravity.google/docs/cli/headless/)
non forniscono il controllo headless richiesto; i simboli interni del binario
non costituiscono un’API supportata. Restano valide le precedenti prove
documentate di rifiuto di `/clear` e `/rewind` headless, non ripetute.

Le nuove prove TUI di `/rewind` e `/clear` mantengono PID e figli raggiungibili
per UUID, ma il nuovo padre ha registro vuoto e il completamento dei figli
riattiva il vecchio padre con il contesto originale. Il solo trasporto TUI
non risolve quindi il requisito. Il seguito documenta anche l'assenza di un
tool nativo di riassociazione e i limiti dell'API pubblica di compattazione SDK.
Per completare AGY occorre un reset nativo del padre che preservi i figli,
o una riassociazione che elimini verificabilmente il vecchio contesto.
Riavviare il padre, perdere o ricreare i figli,
accettare un riassunto approssimato o un semplice prompt cambierebbe il
requisito: nessuna di queste alternative è stata applicata.
