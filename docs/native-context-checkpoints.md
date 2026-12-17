# Checkpoint del contesto nativo

Verifica del 27 settembre 2026. Salvare un riassunto YAAM non dimostra che
la memoria della CLI sia cambiata. La nuova integrazione richiede una
ricevuta verificata prima di registrare la compattazione o l'archiviazione.

## Percorso verificato: padre Codex

`engine/native_context_control.py` riceve solo comandi host, separati dagli
strumenti del modello. Sul thread Codex paginato e inattivo:

1. Legge l'identità e il primo confine della cronologia.
2. Esegue `thread/revert` prima del primo turno.
3. Inserisce il checkpoint come nuovo turno nativo, impedendo ogni uso degli
   strumenti, e ne richiede l'interruzione.
4. Attende il terminale di quel preciso turno e rilegge il testo persistito.
5. Mantiene messaggi e controlli in coda finché il salvataggio host non è
   concluso e confermato. Solo allora rilascia il blocco.

Un semplice `thread/inject_items` non basta: nelle prove il testo iniettato
fuori da un turno sopravviveva alla successiva riscrittura della cronologia.
Per questo il checkpoint è un turno reale, removibile nella compattazione
seguente. La CLI può concluderlo prima dell'interruzione; il rifiuto
`no active turn to interrupt` da solo non costituisce una conferma.

Il payload host comprende messaggi conservati, riassunto, riferimenti ai
file e alle chat autorizzate, task ed elenco dei figli non archiviati. Non
reintroduce i blocchi di tool nativi o i record dei figli archiviati. La
prosa e i messaggi propri del padre rimangono storia del padre; non viene
promessa una cancellazione dei metadati o degli archivi remoti del provider.

Lo smoke reale ha verificato due sostituzioni sullo stesso thread/processo:
il primo token sparisce dopo SUMMARY1, che sparisce dopo SUMMARY2. Il padre
può ancora riattivare lo stesso figlio, il cui contesto resta intatto.
Vedere [prova del padre](codex-parent-context-smoke.md).

## Figlio Codex: protocollo nativo v1

Le nuove sessioni derivano il catalogo dalla CLI installata e selezionano v1
con l'override ufficiale per quella invocazione. Provider e modello non
cambiano; non viene riscritta la configurazione globale. L'incarico originale
è leggibile e associato all'UUID del figlio. La stessa sequenza del controller
paginato può quindi operare sul figlio senza cambiare il suo ID.

La [prova di produzione](codex-v1-production.md) verifica due reset con
inferenza remota, richiamo di SUMMARY2 senza OLD/SUMMARY1, cronologia del padre
conservata e seguito nativo sullo stesso figlio. La prova engine con modello
controllato verifica separatamente MCP, task e grant statici prima e dopo
i reset. Le sessioni v2 preesistenti restano soggette al rifiuto nativo e non
vengono migrate mentre sono in esecuzione.

## Padre Claude: clear nativo sullo stesso processo

`engine/claude_context_control.py` usa `/clear` nel protocollo stream-json.
Il PID resta invariato mentre cambia il `session_id`; non viene aperta una
CLI sostitutiva. La conferma richiede il reset attribuito alla sessione
precedente, il risultato `/clear` attribuito all'UUID inviato, il replay
esatto del nuovo checkpoint e il terminale del medesimo UUID. I risultati
tardivi dei figli non possono cambiare l'identità corrente del padre.

Un blocco host sul padre segue il cambio di ID e nega tutti gli strumenti
durante il checkpoint. Gli eventi dei figli continuano a essere trattati
normalmente. Il comando richiede padre e figli inattivi; il commit su disco
mantiene la medesima barriera transazionale del percorso Codex.

La [prova completa Claude](claude-context-followup.md) attraversa engine,
sessione live, hook e CLI reali con modello locale scriptato. Due checkpoint
mantengono lo stesso figlio riattivabile; le vecchie sentinelle spariscono
dalle richieste modello del padre e un tentativo reale di `Write` viene
negato dal hook. Il contesto dei figli non viene riscritto da `/clear`.

## Padre Grok: rewind della sola conversazione

`engine/grok_context_control.py` usa le estensioni ACP pubbliche con il
prefisso wire `_x.ai/`: legge i punti di rewind ed esegue il reset al prompt
zero con `mode: conversation_only`. Non richiede il ripristino dei file.
Verifica l'assenza dei vecchi confini, avvia il checkpoint e ne richiede
l'interruzione dopo il primo evento di generazione attribuito al suo prompt.
Una notifica di coda non basta: precede l'inserimento nella cronologia.

Dopo il terminale, `_x.ai/session/updates` deve mostrare esattamente il
nuovo input e nessun altro turno utente. La lettura passa sempre dall'API
nativa e attende entro un limite il writer asincrono del provider. Il
salvataggio host avviene solo dopo questa verifica; timeout, conferme
incerte e persistenza diversa mantengono la barriera di recupero.

La sonda riproducibile `scripts/probe_grok_rewind.py --with-child --controller`
ha verificato due reset sullo stesso PID/sessione e il successivo `resume_from`
del figlio nativo. Grok assegna un nuovo ID alla ripresa; non viene dedotto
che sia un interrupt/continuazione dello stesso oggetto interno. Il reset
ACP di un ID figlio ha invece restituito `Resource not found`.

Il successivo [smoke dell'engine](grok-context-followup.md) ha verificato
anche lo snapshot dei permessi: `resume_from` mantiene un solo record YAAM
con tre incarichi e gli alias dei tre run nativi. Un file autorizzato dopo
la creazione soltanto al padre rimane negato al figlio in entrambe le riprese.

## Padre Qwen: ACP con figli preservati

Le nuove sessioni live con scope YAAM usano la CLI installata in modalità ACP.
`engine/qwen_context_control.py` seleziona `engine/qwen_acp_parent_context.py`
quando il trasporto corrente è `acp`. Il reset esegue `rewindSession` sullo
stesso processo e sulla stessa sessione, con `rewindFiles=false`; non svuota
il registro dei figli. È consentito con figli esistenti o ancora attivi.

La ricevuta deve confermare indice zero e nessuna modifica ai file. Il
controller rilegge la history vuota, inserisce il checkpoint e ne attende il
terminale. Un secondo replay deve contenere il testo esatto come unico
input utente, con ID nativo e senza errori o troncamenti. Strumenti e messaggi
del padre restano bloccati fino alla conferma del salvataggio host.

La [verifica Qwen/AGY](qwen-agy-parent-context-followup.md) comprende due reset
con figlio attivo, ripresa dello stesso figlio con memoria intatta, MCP prima
e dopo, domanda con followup accodato, e modalità plan/yolo preservate.
La CLI diretta termina 0; nelle prove engine il teardown esistente termina
la CLI con -9. Processi, hook e MCP sono reali; il modello è un endpoint
locale controllato. Le ricevute e gli hash sono conservati nel rapporto.

Le sessioni stream-json già avviate conservano il percorso `/clear`, che
rimane rifiutato se sono stati creati figli perché cancella il loro registro.
Non vengono migrate né riavviate automaticamente. La nuova capacità si
applica alle sessioni avviate con il codice aggiornato.

## Errori e persistenza

Un rifiuto precedente al reset lascia intatto il contesto. Un errore dopo
il reset conserva invece il blocco e restituisce `recoveryRequired`: serve
ripetere il checkpoint o fermare la sessione padre prima di riprendere.
La mancata ricezione del terminale non riabilita gli strumenti del turno
interno. Un errore di scrittura su disco invia un abort e non libera i
messaggi accodati. Un rilascio non confermato viene segnalato separatamente
dal salvataggio già avvenuto, senza ripristinare in UI un checkpoint vecchio.

Una compattazione riuscita invalida anche gli snapshot nativi su disco:
una successiva sessione non deve ricaricare la storia precedente al
riassunto. Quando il padre non ha una CLI viva, non esiste memoria residente
da mutare; il nuovo contesto viene ricostruito dal documento aggiornato.

## Figli degli altri provider: generazioni native

Per Claude, Qwen, Grok e Antigravity, il controller crea una nuova esecuzione
nativa nella stessa sottochat logica. Un journal host distingue ID corrente
e ID ritirati; il candidato riceve solo il checkpoint e lo snapshot originale,
con strumenti negati fino al commit. Il padre conserva contesto e processo.

Sono verificati due ricambi consecutivi, successivo messaggio al figlio,
grant invariati e rifiuto delle vecchie identità. Le prove di riapertura
interrompono realmente l'engine prima del commit e ricreano la generazione
dal record originale, senza riabilitare il contesto incerto. Vedere
[transazione e ricevute](native-child-generation-replacement.md).
La compattazione salvata mentre il padre è inattivo registra un intento
persistente. Alla riapertura, un turno di manutenzione applica il checkpoint
prima del messaggio dell'utente; senza ricevuta nativa il messaggio rimane
in coda e la UI segnala il recupero necessario. Sono verificati due cicli
per ciascuno dei cinque provider: 60 controlli per le quattro generazioni
sostitutive e 12 per Codex v1 sul medesimo UUID. I quattro scenari Electron
aggiuntivi verificano il percorso main/preload/IPC, la conservazione di
riassunto e bozza e il mancato inoltro dopo un errore di conferma. Le prove
Electron simulano il provider; gli smoke separati usano le CLI reali con
modello locale controllato. Vedere anche i report
`evidence/native-child-offline-parent-review.json` e
`evidence/codex-offline-parent-review.json`.

## Limiti verificati

- Codex 0.154.0 rifiuta `thread/revert` sui figli multi-agent v2:
  `direct app-server input is not allowed for multi-agent v2 sub-agents`.
  Due tentativi hanno conservato esattamente gli storici di padre e figlio.
  La [prova del figlio](codex-child-context-smoke.md) è negativa.
- Thread Codex legacy: nessuna riscrittura, perché non è stato verificato
  l'intero contratto di reset e rilettura della cronologia di quella forma.
- Figli Claude, Qwen, Grok e Antigravity: la sostituzione host sul medesimo
  UUID non è disponibile; il percorso verificato usa il ricambio nativo
  descritto sopra. Le precedenti
  [sonde Claude/Qwen](native-child-context-claude-qwen.md) documentano i
  controlli pubblici e i rifiuti del reset sullo stesso UUID. Non invalidano
  il ricambio di generazione ora verificato.
- Padre Antigravity 1.2.12: le nuove prove con un turno già concluso e stdin
  ancora aperto rifiutano esplicitamente `/clear` e `/rewind 0` in print mode,
  senza richiesta al modello, e terminano con exit 2. Il rifiuto vale anche
  nel protocollo stream-json di più turni; non dipende dall'autenticazione.
  Riprodurre con `scripts/probe_agy_context.py --output <directory-nuova>` e
  `--command '/rewind 0'`. Report osservati in
  `.cache/agy-native-clear-final/report.json` e
  `.cache/agy-native-rewind-final/report.json`: processo e reader terminati,
  nessuna sostituzione del contesto dichiarata. Inviare il comando come
  testo letterale tramite `--disable-slash-commands` non sarebbe un reset.
  Il [contratto ufficiale degli hook](https://antigravity.google/docs/hooks/)
  permette a PreInvocation/PostInvocation di aggiungere step e regolare
  l'esecuzione, ma non documenta una sostituzione della traiettoria residente.
  Un messaggio aggiunto non viene quindi presentato come rimozione della storia.
  Le successive [prove TUI](agy-parent-context-tui-followup.md) confermano
  che il rewind interattivo apre una nuova conversazione nello stesso PID,
  ma una notifica del figlio riprende il vecchio padre con la sua history.
  Tre [varianti PreInvocation](agy-preinvocation-retirement-followup.md)
  non impediscono quella nuova inferenza. I 28 controlli dell'audit
  documentano il fallimento (`requirementFulfilled=false`), non un reset
  riuscito. La successiva [prova della cronologia integrale](agy-serialized-child-history-followup.md)
  ha verificato questo percorso con 70 controlli: ritiro dei vecchi figli
  prima del rewind e ricreazione di veri figli nativi dalla loro cronologia
  esportata, nello stesso processo padre. L’[integrazione di produzione](agy-parent-integrated-final.md)
  ora verifica due figli e due cicli, permessi nativi e recupero attraverso
  pool, storage, engine e CLI. Il nuovo checkpoint viene salvato prima
  della ripresa; il primo nuovo messaggio esclude la storia superata.
  Sono supportate le nuove sessioni TUI POSIX e le cronologie testuali
  complete entro i limiti dichiarati. Il padre ha ricontrollato i 60 hash
  e l’assenza dei 34 PID del manifest finale. I teardown forzati rimangono
  espliciti nei risultati, senza dichiararli uscite spontanee.

Anche gli [hook di compattazione Qwen](https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/)
non forniscono un setter: PostCompact notifica il riassunto nativo ma ignora
il proprio output. Non viene usato per dichiarare applicato un checkpoint
che il provider non ha realmente confermato.

La compattazione o archiviazione di una sessione viva non supportata
restituisce quindi un errore esplicito. I percorsi E/R e il reset del padre
Antigravity sono verificati nelle condizioni documentate. La revisione
finale della cancellazione fisica dei dati archiviati è tracciata nel
[rapporto generale](subagent-verification.md). Nessun reset viene emulato
chiedendo al modello di dimenticare.
