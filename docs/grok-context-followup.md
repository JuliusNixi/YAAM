La prova completa dell’engine **passa**, dopo la correzione della ripresa Grok: 19 controlli checkpoint e 4 controlli sui permessi sono veri. Due checkpoint avvengono sullo stesso processo e sulla stessa sessione padre. Tre run nativi condividono un solo record YAAM, tre incarichi e lo snapshot originale. Il file autorizzato successivamente soltanto al padre resta negato al figlio dopo entrambe le riprese.

Evidenza finale: `evidence/grok-context-followup.json` (locale). La prova negativa precedente (file locale `evidence/grok-context-followup-negative.json`) è conservata senza riscriverla. Log completi: `.cache/grok-context-engine-resume-fixed-final/` per il successo e `.cache/grok-context-engine-followup-final/` per il difetto originale. Contengono `report.json`, richieste/eventi nativi, richieste/risposte host e richieste al modello, tutti sintetici.

Riproduzione, con una directory output nuova:

```sh
python3 scripts/probe_grok_context_engine.py \
  --output .cache/grok-context-engine-resume-fixed-final \
  --tool-race --permission-audit --timeout 60
```

La CLI è `grok 1.0.41 (4220f3b224a6)`. Il worker esegue `engine.chat.main` con `ChatInteractions`, `LiveChatSession`, controller, iniezione MCP e hook reali. Una sottoclasse di `JSONLineProcess` registra il trasporto e ritarda di 700 ms il primo cancel per far eseguire davvero il controllo dell’hook sul tool tentato. Non sostituisce owner, sessione, controller o hook. La home di runtime, le configurazioni, il workspace e il server HTTP sono temporanei e isolati. Tutte le richieste modello vanno al loopback con una chiave sintetica; nessun account o configurazione personale viene letto. L’home temporanea serve anche perché l’iniezione Grok risolve `~/.grok` tramite `Path.home()`.

Il modello della conversazione e dei figli è sempre `fake-model`, con effort non impostato e selezione host invariata (`grok:bypassPermissions:off`, limitata alla fixture). Grok invia una richiesta ausiliaria di titolo con il suo default `grok-4.6`, anch’essa al server loopback. Il probe non riscrive le scelte dell’utente, la CLI globale o altri provider.

Ogni checkpoint verifica il confine iniziale, invia `_x.ai/rewind/execute` con `targetPromptIndex: 0`, `mode: conversation_only`, `force: true`, conferma l’assenza di vecchi confini, inietta il riassunto e attende la verifica tramite `_x.ai/session/updates`. Il primo output attribuito al checkpoint provoca il cancel; il semplice evento di accodamento non lo provoca. Le ricevute native dei due rewind riportano successo, indice zero, modalità richiesta e nessun file ripristinato.

La fixture accoda un followup dopo ciascuna preparazione e invia un secondo aggiornamento concorrente: questo viene rifiutato e il followup non riceve ACK prima del release col token corretto. Entrambi i release passano. Le richieste modello successive non contengono il vecchio marker; dopo il secondo reset sparisce anche il primo riassunto. Il tentativo nativo `write` durante il primo checkpoint riceve `Native context checkpoints cannot use tools` dall’hook reale, non crea il file e non appare tra i tool mostrati all’host.

Il processo engine finale è 87950; la CLI è 87958. Il processo nativo resta lo stesso per tutta la prova. L’engine termina con codice 0. La CLI termina con `-9` e `shutdownForcedByEngine: true`: `JSONLineProcess.finish()` chiude stdin, concede il grace period e termina il processo ACP rimasto residente. Non è un successo nativo con exit 0 e non viene presentato come tale. Il probe non ha dovuto intervenire con un cleanup esterno. Sono stati verificati assenti tutti i 18 gruppi processo delle nove iterazioni, incluse le prove negative e diagnostiche.

L’audit del helper ha trovato un difetto corretto in `engine/grok_context_control.py`: le notifiche `subagent_*` possono portare il `sessionId` del padre. Il controller ora le lascia elaborare anche durante un checkpoint. Il test `test_child_lifecycle_under_parent_session_id_is_not_swallowed` verifica il caso senza sbloccare la transazione. Restano attivi i controlli su risposta errore, ack incompleto, modalità rewind errata, timeout, verifica asincrona della cronologia e barriera di recupero dopo una mutazione incerta. La regressione finale passa **145 test** in 11,915 secondi:

```sh
python3 -m unittest tests.test_grok_subagent_resume tests.test_subagent_scope_snapshot \
  tests.test_subagent_lifecycle_review tests.test_subagents tests.test_subagent_contract \
  tests.test_grok_context_control tests.test_native_context_control \
  tests.test_live_provider tests.test_native_subagent_controls
```

La ripresa del figlio usa esclusivamente `spawn_subagent` con `description`, `resume_from`, `prompt` e `background: false`. È il provider stesso a generare un nuovo ID per ciascun run. I tre ID osservati sono:

| Run | ID nativo | `resumed_from` |
| --- | --- | --- |
| Creazione | `ID-01` | assente |
| Prima ripresa | `ID-02` | primo ID |
| Seconda ripresa | `ID-03` | secondo ID |

L’ultima richiesta modello del figlio contiene l’incarico originale e gli output `CHILD_ACK_1` e `CHILD_ACK_2`. Il contesto nativo è quindi preservato nella catena di ripresa. Questa prova non dimostra che ogni byte interno del provider sia invariato. Il reset ACP diretto di un figlio resta non supportato dal controller; il probe diretto precedente aveva ricevuto `Resource not found` per quel target. Non vengono usati `send_subagent_message`, chiamate MCP sostitutive o una seconda CLI.

Il difetto originale era nella correlazione host: la prova negativa mostrava tre record YAAM, ciascuno con un solo incarico. La prova finale mostra soltanto `call_2`, tre incarichi e tutti gli alias nativi e delle chiamate di ripresa. La selezione provider/modello/effort/permission mode resta invariata.

La verifica dei permessi usa sei vere chiamate `read_file`, senza leggere direttamente snapshot o chat interne. Il wrapper della fixture registra input/output degli hook ed esegue il comando originale senza sostituirne la decisione. Il confronto prima/dopo è:

| Momento | File autorizzato alla nascita | File tardivo prima della correzione | File tardivo dopo la correzione |
| --- | --- | --- | --- |
| Figlio iniziale | consentito | negato | negato |
| Prima ripresa nativa | consentito | consentito, regressione | negato |
| Seconda ripresa nativa | consentito | consentito, regressione | negato |

Il file tardivo è citato soltanto nel `sourceText` del followup host al padre. Il prompt di ripresa contiene solo `VERIFY_CHILD_RESUME_FIRST` / `VERIFY_CHILD_RESUME_SECOND`: non c’è una delega del file al figlio. Nella prova finale l’autorizzazione iniziale resta disponibile e lo scope non si allarga con i permessi attuali del padre.

Letture dirette dei file `subagent-scope.json` della fixture sono state rifiutate dal controllo accessi di questa sessione. Non sono state aggirate né sono state lette altre chat. La conclusione sui permessi deriva dai contenuti effettivamente restituiti dai tool nativi e dai record host pubblicati dall’engine.

La correzione è stata applicata dopo l’estensione esplicita dell’ambito. Le modifiche sono:

- `engine/subagents.py`: `resume_from` riusa il record, lo snapshot e il percorso esistente di aggiornamento dell’incarico.
- `engine/stream.py`, solo ramo Grok: riconosce l’envelope reale `_x.ai/session_notification` e collega il nuovo ID tramite `resumed_from`. Questa seconda causa impediva al precedente parser di osservare la relazione prima dell’avvio del run. Il run attivo resta separato dagli alias precedenti: notifiche tardive non possono completarlo o sostituirlo. Il collegamento dello snapshot funziona anche senza l’evento del tool di spawn.
- `engine/file_access_hook.py`: tratta `resume_from` come un target nativo e permette la ripresa soltanto verso uno snapshot attivo e non ambiguo dello stesso padre. Target sconosciuti, malformati, ambigui o archiviati sono negati prima dell’esecuzione.
- `engine/subagent_scope.py`: l’indice degli alias è autorevole. Una collisione `null` non viene riaperta tramite trascrizioni vecchie o snapshot diretti. Tutti gli alias dello snapshot partecipano alla verifica dell’archivio; senza indice, più snapshot candidati vengono negati.

Non è stato modificato il routing Qwen/Antigravity. I cambiamenti allo stream e ai controlli dei tool sono quelli necessari alla ripresa Grok; il lookup degli alias mantiene la regola comune di negare identità ambigue o archiviate.

I sette nuovi test in `test_grok_subagent_resume.py` verificano due riprese con snapshot invariato e sei alias equivalenti; envelope nativo senza evento del tool; notifiche tardive; archivio tramite ID originale o alias precedenti; collisioni nell’indice e nelle trascrizioni; target sconosciuti o malformati. Usano radici temporanee proprie e le API di produzione per verificare gli snapshot.

Lo smoke finale restituisce exit 0, con `passed`, `checkpointChecksPassed` e `permissionChecksPassed` tutti veri. La prova negativa resta conservata separatamente. Nessun processo è rimasto attivo.

*Session identifiers in these testing notes have been replaced with local labels.*
