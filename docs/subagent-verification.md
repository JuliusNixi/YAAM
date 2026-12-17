# Verifica dei subagenti YAAM

## Esecuzione dell'incarico nelle cinque chat: 5 ottobre 2026

Corretti ulteriori blocchi di avvio MCP, identità Qwen, catalogo Antigravity,
attesa senza shell, delega e completamento coerente. La richiesta originale
passa su cloni con modelli remoti e permessi originali di `@chickpea`,
`@banana`, `@church` e `@root`: un figlio nativo, data scritta prima
dell'attesa reale di 60 secondi, data aggiornata e verifica finale del padre.

`@observatory` resta bloccata da HTTP 429 `subscription:free-usage-exhausted`
dell'account Grok. Il trasporto passa con modello controllato; la prova remota
resta aperta. Le chat originali non sono state riavviate o dichiarate riuscite.

Passano 2.025 test Python (5 saltati; due moduli audio esclusi per dipendenze
assenti), 1.441 Node, 10 scenari Electron delle sottochat e 5 di separazione
dalle chat globali con 90 chiamate MCP reali. Sono passate inoltre le cinque
prove native con modello controllato e attesa realmente trascorsa.

[Rapporto completo, metodo, limiti e passi per la ripresa](five-chat-clones.md).

## Distinzione tra subagenti e chat globali, caso @swimsuit: 4 ottobre 2026

I record autorizzati confermano che `@swimsuit` era una chat globale Qwen
creata da `@church`, alla quale era stato inviato il compito destinato a un
subagente. La regressione usa la richiesta originale completa, verificata
parola per parola contro il record storico.

Il controllo su `create_chat` respinge già quella richiesta prima dell'IPC,
della creazione di directory, della proprietà e della coda messaggi. Questa
verifica ha individuato e chiuso un ulteriore varco: una vecchia richiesta
autentica di creare una chat globale poteva essere riutilizzata dopo una
nuova richiesta di soli subagenti. Il contesto calcola ora un booleano dai
soli messaggi autentici dell'utente, in ordine cronologico. Una richiesta di
subagenti impedisce quel riuso; una continuazione neutra mantiene il blocco.
Compattazione, testo del modello, citazioni e messaggi ricevuti da altre chat
non lo rimuovono. Il booleano non copia messaggi del padre nei figli.

Una nuova richiesta esplicita di una chat globale riabilita la creazione.
Restano i permessi di lettura e messaggistica delle chat già autorizzate.
Verificata anche una richiesta con due frasi separate per subagenti e chat
globale: la chat viene creata vuota e il successivo messaggio viene accodato.
`write_chat_message` e `send_chat_message` condividono autorizzazioni e
deduplicazione; nessuno dei due instrada messaggi ai subagenti. Le istruzioni
dei cinque provider nominano ora entrambi gli strumenti di messaggistica.

Esito finale: **436 test Python eseguiti e passati su 438 raccolti, 209 test
Node e 4 harness Electron passati**. Le due prove saltate richiedono il CLI
Claude, assente in questo ambiente; la sua configurazione MCP, il bridge e
lo storage sono verificati. Il nuovo harness esegue **90 chiamate MCP reali**
attraverso le configurazioni di Codex, Claude, Grok, Qwen e Antigravity;
l'harness di gestione ne esegue altre **63**. Nessun tentativo respinto crea
chat, proprietà o messaggi. Il caso positivo produce un solo messaggio
durevole, anche passando da entrambi gli strumenti. La UI verifica risposte
al mittente, allegati, permessi, assenza di cicli di risposta e dieci scenari
di sottochat native nelle due combinazioni di tema.

Corretto anche l'harness UI dei messaggi: aprire una destinataria attiva
richiede `isRunning`, con il selettore del modello bloccato. Il precedente
test aspettava erroneamente il selettore abilitato. La verifica completa
della risposta al mittente passa dopo la correzione dell'attesa.

Tutti i dati e i profili di prova sono separati dalla cronologia reale; i due
record storici mantengono gli stessi hash. Sono prove del codice e dei
protocolli, senza nuova inferenza remota. Il riconoscimento conservativo
delle richieste resta in italiano e inglese e respinge le frasi ambigue.
**Riavviare YAAM per caricare i sorgenti aggiornati nei processi residenti.**
Comandi, esiti e hash (file locale `evidence/swimsuit-subagent-history-separation.json`).

## JSON dell’attesa nel subagente di @zebra: 4 ottobre 2026

Lo screenshot e il record autorizzato di `@zebra` mostrano il figlio Codex
`Aspettatore e Salutatore`, con modello `gpt-6-astra`. Il suo resoconto era
seguito dalla ricevuta del tool `wait` del padre: `agentsStates` e
`receiverThreadIds`. Il parser copiava nel transcript del figlio l’intero
oggetto di coordinamento come se fosse una risposta, benché il messaggio
finale fosse già stato ricevuto dal flusso nativo.

Il trasporto estrae ora esclusivamente il `message` di ciascun figlio noto
con stato `completed`, senza duplicare un resoconto già ricevuto. Una ricevuta
con più figli mantiene separati i loro risultati; UUID sconosciuti, stati
pendenti e strutture incomplete non diventano risposte. Gli errori nativi
conservano la propria diagnostica. La ricevuta rimane nel blocco tool del padre.

Il parser canonico corregge anche la visualizzazione della cronologia: elimina
una copia solo quando lo schema è esattamente quello di una ricevuta Codex
completata con un unico UUID e il messaggio ripete integralmente il resoconto
immediatamente precedente. Conserva esempi in codice o citazioni, JSON isolato,
oggetti incompleti o diversi e risultati dei tool. La stessa lettura pulisce
i campi `answerText` storici nei seed delle sottochat, nella memoria del padre,
nei prompt e nella compattazione. Il cambiamento al parser invalida la cache
HTML al successivo avvio, attraverso il fingerprint già presente.

La verifica sul record originale conferma una sola occorrenza del resoconto,
i quattro blocchi Shell, gli orari `01:16:03` e `01:17:12`, la durata
`60,0019 secondi` e la ricevuta `wait` del padre. Il file originale mantiene
lo stesso hash. Non sono stati letti né riscritti i file privati del figlio.

Verifica finale: **283 test Python in 17 moduli isolati, 276 test Node e
10 scenari Electron passati**, senza test saltati. Electron verifica anche
la cronologia Codex nei due temi e mantiene la regressione degli hook Grok.
Sono verificati separatamente il record originale e il processo reale che
costruisce il contesto.
Esiti, log e hash dei sorgenti (file locale `evidence/zebra-codex-collab-parsing.json`).

**Occorre riavviare YAAM per caricare il parser nei processi residenti.**

## Risoluzione falsa nel subagente di @root: 4 ottobre 2026

Lo screenshot e la lettura autorizzata di `@root` identificano Qwen con modello
`glm-5.2`, effort `default`, modalità `qwen:default`. Il primo comando per
stampare data/ora e attendere aveva ricevuto `User did not allow tool call`,
seguito dalla ricevuta `The tool had already completed; its output was
discarded.` I due lanci successivi, con argomenti vuoti, erano stati annullati.
Il padre aveva dichiarato risolti tutti e tre i tentativi, scrivendo «Nessun
lavoro completato»: il motivo riportato dal modello come problema di timing
non costituisce una prova della causa o della conclusione dell'incarico.

Il controllo generale introdotto per `@church` e rafforzato per `@banana`
respingeva già i tre riepiloghi prima di questo intervento. Sono state aggiunte
le due frasi originali di `@root` alle regressioni Python e JavaScript; gli
ultimi due tentativi condividono la stessa frase. Le regressioni verificano
anche il rifiuto attraverso il server MCP reale, gli eventi di risoluzione,
l'archiviazione e la sostituzione del contesto nativo. Electron prova entrambe
le frasi nei cinque provider e nei due temi: stato fallito, X nascosta, errore
visibile e nessun banner verde.

La verifica sul record originale già salvato conferma il recupero dello stato
`failed` e di `needsReview` sia in Python sia nell'interfaccia e nel contesto
JavaScript. Il riepilogo incoerente non completa l'incarico e non autorizza
l'archiviazione. Il file originale e le ricevute native restano conservati.

Verifica finale: **205 test Python in 16 moduli isolati, 318 test Node e 10
scenari Electron passati**, senza test saltati. I casi condivisi sono 60;
rimangono accettate tutte le 14 risoluzioni valide precedenti di questa chat.
I sorgenti sono rimasti identici durante i test e i gruppi di processi dei
test risultano conclusi.
Comandi, esiti, log e hash (file locale `evidence/root-subagent-resolution-guard.json`).

**Occorre riavviare YAAM per caricare il controllo nei processi e
nell'interfaccia residenti.** Il controllo impedisce la falsa risoluzione;
un diniego o un annullamento mantiene il proprio esito. La verifica non ha
riavviato l'istanza corrente né i figli storici e non ha usato inferenza remota.

## Risoluzione falsa nel subagente di @banana: 4 ottobre 2026

Lo screenshot mostra un banner di incarico risolto sopra il fallimento nativo
Qwen `The tool had already completed; its output was discarded.` La lettura
autorizzata di `@banana` identifica `qwen3.8-max`, effort `default`, modalità
`qwen:default`. Il primo comando `date` aveva ricevuto `User did not allow
tool call`; il padre aveva poi chiuso il figlio dichiarando «Non risolto dal
child» e «Nessuna parte del compito risulta svolta». Anche il tentativo di
lancio cancellato era stato dichiarato risolto. La verifica del solo errore
era stata confusa con la verifica dell'incarico.

Le due frasi originali riproducono una lacuna del controllo introdotto per
`@church`: «Verificato leggendo read_subagent» veniva accettato come prova di
conclusione, anche senza risultati. Il controllo Python e quello condiviso
da renderer e storage respingono ora una verifica del solo transcript o stato,
la verifica di risultati mancanti e le dichiarazioni di lavoro non eseguito.
La cancellazione di un tool o del lancio non equivale alla cancellazione
dell'incarico da parte dell'utente. Le istruzioni del padre chiariscono entrambe
le distinzioni. Rimangono ammesse la conclusione verificata del lavoro, anche
altrove, e l'annullamento esplicito dell'incarico.

Il controllo viene applicato prima di modificare lo stato e anche quando si
ricostruiscono snapshot, memoria, contesto, sottochat e archivio. I record con
le frasi di `@banana` conservano l'errore nativo e la necessità di revisione;
non mostrano il banner verde, non abilitano la X e non autorizzano l'archiviazione
o la sostituzione del contesto nativo. Un evento incoerente non libera il
processo padre. Il controllo rimane una verifica conservativa di coerenza dei
riepiloghi italiani e inglesi: il padre deve comunque verificare il lavoro.

Verifica finale: **205 test Python in 16 moduli isolati, 312 test Node e 10
scenari Electron passati**, senza test saltati. Python e JavaScript condividono
58 casi, comprese le due frasi originali. Il server MCP in un processo reale
rifiuta tutti i riepiloghi negativi senza notificare una risoluzione. Electron
verifica le frasi di `@banana` nei cinque provider e nei due temi. Le 14
risoluzioni valide precedenti di questa chat restano accettate. I sorgenti
rimangono identici durante la verifica e i gruppi di processi dei test risultano
conclusi. Comandi, esiti, log e hash (file locale `evidence/banana-subagent-resolution-guard.json`).

La cronologia originale di `@banana` è conservata. Il diniego del comando e
l'errore della CLI mantengono il loro esito; questo intervento impedisce che
vengano presentati come un incarico risolto. L'istanza corrente non è stata
riavviata né è stata richiesta una nuova inferenza remota. **Occorre riavviare
YAAM per caricare la correzione nei processi e nell'interfaccia residenti.**

## Autorizzazione del subagente in @chickpea: 4 ottobre 2026

La lettura autorizzata di `@chickpea` identifica Antigravity con
`gemini-3.8-flash-high` in modalità `antigravity:request-review`. Il figlio
«Aspettatore e Salutatore» era stato avviato, ma il suo `view_file` per leggere
lo schema `YAAM_subagent_name_sys/report_subagent_name.json` ricadeva nella
cartella temporanea privata del padre. Il controllo file richiedeva correttamente
un'autorizzazione; il gestore TUI riconosceva soltanto approvazioni MCP dei figli
e interrompeva il padre con `Antigravity child approval is not correlated with
a native child and its pending tool.` Il figlio risultava poi fallito perché la
sessione del provider era uscita prima della conclusione.

La disponibilità iniziale degli MCP pubblica ora nell'hook un elenco esatto di
schemi dei server di sistema, con hash del contenuto. Il `view_file` nativo può
leggere queste sole definizioni dopo i controlli su identità, snapshot, tool e
checkpoint. I file devono essere regolari, di dimensione limitata e senza link;
un contenuto modificato viene respinto anche nei turni successivi. Gli schemi
sono protetti dalla scrittura del modello. Questa autorizzazione interna non
diventa un grant sui file del padre e non entra nello snapshot dei permessi
del figlio. Cronologia, credenziali e altri file del runtime restano privati.

Il gestore TUI correla anche richieste native di lettura file e degli altri
tool riconosciuti con l'origine del figlio e la ricevuta del tool pendente.
Ricontrolla l'identità e tutti gli argomenti prima della scelta e attende la
ricevuta nativa di diniego. Una necessità del figlio viene registrata per il
padre senza aprire il callback utente né terminare il turno principale. Il
diniego del tool resta visibile; lo stato nativo del figlio rimane distinto
dall'attesa di autorizzazione fino alla sua ricevuta terminale effettiva.

Verifica finale: **305 test Python passati in 20 moduli isolati e 104 test
Node passati**. Il totale Python comprende 14 prove con CLI installate contro
un modello locale deterministico; due prove Claude sono saltate perché la CLI
non è installata. Le regressioni riproducono la lettura dello schema di
`@chickpea`, la richiesta instradata al padre e una successiva approvazione del
padre nella stessa sessione. Sono verificati anche cambio del tool pendente,
revoca, checkpoint, file privati, schemi alterati, link, FIFO e Stop nativo.
Profili e dati sono separati; i sorgenti non cambiano durante i test e nessun
gruppo di processi dei test rimane attivo.
Comandi, esiti, log e hash (file locale `evidence/chickpea-antigravity-authorization.json`).

Le prove TUI usano pannelli e ricevute deterministici; le prove con CLI reali
usano il modello locale. Per caricare la correzione nei processi residenti
occorre riavviare YAAM, quindi riprendere la richiesta in `@chickpea`.
L'istanza corrente e la cronologia dell'incidente sono conservate.

## JSON degli hook Grok nel subagente di @observatory: 4 ottobre 2026

Lo screenshot e la lettura autorizzata di `@observatory` mostrano lo stesso
evento `hook_run_started`, con `event_name: pre_tool_use`, copiato sia come
testo iniziale del figlio sia come `Result · run_terminal_command`. Il parser
gestiva soltanto `hook_execution`: gli altri hook, poiché contengono un
`tool_name`, entravano nel gestore generico dei risultati. Il loro `sessionId`
veniva poi usato per attribuire quel JSON alla risposta ufficiale del figlio.

`apply_grok_event` filtra ora la famiglia di eventi `hook_*` prima di instradare
le sessioni e interpretare i risultati. Il filtro copre gli eventi flat e le
tre buste ACP già supportate, anche con il solo `sessionUpdate`. Gli hook non
creano figli, non cambiano stati e non vengono salvati come risposte o risultati.
Le vere chiamate, i risultati, gli errori dei tool e il JSON citato dal modello
o restituito da un file restano nel loro percorso normale.

Il parser canonico ripara anche la visualizzazione della duplicazione già
salvata: richiede due oggetti identici e adiacenti, lo schema dell'hook Grok,
un risultato completo e il titolo corrispondente al tool. JSON isolato,
esempi in codice, risultati di altri tool/sessioni e stream incompleti vengono
preservati. Questa riparazione interessa lettura e rendering, senza riscrivere
la cronologia. La firma della cache include ora `engine/transcript.py`, così
il vecchio HTML non viene riutilizzato dopo l'aggiornamento del parser.

Verifica finale: **182 test Python in 8 moduli, 61 test Node e 10 scenari
Electron passati**. La regressione riproduce il JSON dello screenshot prima
della correzione; verifica 75 combinazioni di hook, formato e sessione, i
risultati persistiti del figlio, gli errori reali e gli esempi letterali.
Electron copre i cinque provider nei due temi e verifica nel figlio Grok
che il JSON scompaia mentre comando, output e risposta restano visibili.
Un test della cache verifica anche modifiche del parser con identica dimensione.
Profili e dati dei test sono separati dall'istanza corrente, tutti i processi
dei test sono conclusi. Comandi, log e hash (file locale `evidence/observatory-grok-hook-parser.json`).

Per caricare la correzione nei processi residenti occorre riavviare YAAM.
L'istanza corrente e il subagente di `@observatory` non sono stati riavviati;
non è stata eseguita una nuova inferenza remota.

## Chiusura prematura in @church: verifica dello screenshot del 4 ottobre 2026

Lo screenshot mostra una risoluzione accettata con la frase «Nessun passo
completato. Necessario riavviare». La lettura autorizzata di `@church` conferma
che il primo comando del figlio `call_240dc788b5e945d793943aad` era stato
negato dall'utente: `User did not allow tool call`. Il tool nativo Qwen aveva
poi restituito `The tool had already completed; its output was discarded.`.
Il padre ha dichiarato risolto quell'incarico, avviato ulteriori tentativi
cancellati e infine creato una chat globale. Il blocco sulle chat globali del
precedente intervento passa ancora; questo intervento corregge anche la
risoluzione prematura mostrata nello screenshot.

`resolve_subagent` verifica ora la coerenza del riepilogo prima di cambiare
stato, notificare o scrivere. Le dichiarazioni riprodotte di lavoro incompleto,
fallimento senza risultato e riavvio necessario vengono respinte con istruzioni
per mantenere il figlio pendente e usare, quando disponibili, i controlli nativi
sullo stesso figlio. Il riepilogo viene controllato integralmente e dopo
l'abbreviazione: il motivo della chiusura deve restare leggibile. Una verifica
del solo errore e la ricevuta nativa contenente `completed` non dimostrano che
l'incarico sia concluso. Il padre può spiegare una conclusione verificata
altrove o perché l'incarico non è più necessario. Può inoltre registrare
metadati su un fallimento senza chiudere il task.

La stessa validazione attraversa snapshot e memoria Python, contesto
ricostruito e compattazione, gestori Electron live/one-shot, UI e archivio.
Un record salvato con il riepilogo dello screenshot conserva l'errore e la
necessità di revisione; non mostra il banner verde, non abilita la X e non
autorizza l'archiviazione. Un evento incoerente non libera il processo padre
mentre restano incarichi pendenti. I messaggi e i dati originali di `@church`
rimangono conservati. Le 14 risoluzioni già verificate di questa chat continuano
a superare il nuovo controllo.

Verifica finale: **338 test Python in 26 moduli, 265 test Node, 10 scenari
Electron e 63 chiamate MCP reali passati**. Python e JavaScript condividono
34 casi, tra cui le quattro chiusure errate di `@church`. Il server MCP reale
rifiuta la frase dello screenshot prima di notificare un completamento.
Gli scenari Electron coprono i cinque provider nei due temi; i gestori di
sessione coprono eventi live e one-shot e la persistenza degli incarichi
pendenti. L'harness sulle chat globali attraversa MCP Python, bridge,
dispatcher e storage. Profili, progetti e dati sono separati dall'istanza
corrente; i processi dei test sono conclusi.
Comandi, esiti, log e hash (file locale `evidence/church-subagent-resolution-guard.json`).

Il controllo della formulazione è conservativo sui casi italiani e inglesi
verificati; la valutazione effettiva del lavoro resta responsabilità del padre.
I dinieghi dell'utente e gli errori reali della CLI mantengono il loro esito.
Non è stata eseguita una nuova inferenza remota. **Occorre riavviare YAAM per
caricare le modifiche nei processi già residenti**; l'istanza corrente non è
stata fermata o riavviata durante queste verifiche.

## Chat globale usata al posto di un subagente: correzione del 4 ottobre 2026

Il contesto autorizzato di `@church` conferma la causa: Qwen con
`deepseek-v4-pro`, effort `max`, aveva prima invocato il tool nativo `agent`.
Dopo un errore e successive cancellazioni, il modello ha scelto `create_chat`
come alternativa e poi ha inviato l'incarico alla nuova chat globale. La richiesta
dell'utente autorizzava soltanto un subagente. La creazione è stata accettata
perché mancava un controllo eseguibile su questa distinzione.

`create_chat` richiede ora `user_quote`: una frase intera autentica dell'utente
che chieda la creazione di una chat globale. Il bridge Python verifica provenienza
e richiesta prima dell'IPC. Il controllo conservativo riconosce richieste
esplicite in italiano e inglese, le lingue distribuite con YAAM; richieste di
subagenti, negazioni, semplici riferimenti e apertura di chat esistenti non
autorizzano la creazione. Frasi ambigue vengono respinte con una spiegazione.
Le parole del modello, le citazioni e i messaggi provenienti da altre chat
non sono autorizzazioni dell'utente.

Il dispatcher Electron richiede l'attestazione del bridge prima di validare
il modello, creare directory o registrare proprietà. I vecchi client che non
forniscono l'attestazione vengono respinti. Gli argomenti del tool non possono
forgiare l'attestazione. Le istruzioni MCP e quelle native dei cinque provider
vietano esplicitamente il ripiego su chat globali dopo errori, cancellazioni
o dinieghi; richiedono i controlli nativi sul figlio oppure la segnalazione
del limite. La creazione esplicita di una chat globale resta disponibile
senza una nuova finestra di approvazione.

Verifica: **102 test Python, 107 test Node e 63 chiamate MCP reali passati**.
L'harness Electron attraversa server MCP Python, bridge autenticato, dispatcher,
storage e trasporto messaggi con progetto e profilo separati. Riproduce il
tentativo di `@church`, verifica che non crei chat o proprietà, e verifica una
creazione legittima successiva. Controlla anche comunicazioni e permessi.
Sono verifiche deterministiche del protocollo; non è stata eseguita una nuova
inferenza remota. Comandi ed esiti (file locale `evidence/chat-global-subagent-guard.json`).

La correzione vale per processi caricati con i sorgenti aggiornati. Per aggiornare
anche i processi già residenti occorre riavviare YAAM; l'istanza corrente non è
stata arrestata. La cronologia e le chat dell'incidente non sono state modificate.

## Precisazioni S, B.bis, B.tris e P.bis completate

Verifica conclusiva del 3 ottobre 2026: **361 test Python in 24 moduli isolati,
183 test Node e 92 controlli Electron passati**. Altre **14 prove con CLI reali**
passano; due prove Claude sono saltate perché la CLI non è installata in questo
ambiente. Le regressioni del protocollo e dei gateway Claude passano. Le CLI
usano modelli locali deterministici: questi controlli verificano il trasporto
e le autorizzazioni, senza costituire prove di inferenza remota.
I quattro harness Electron hanno dati e profili separati; gli hash dei sorgenti
rimangono invariati e nessun gruppo di processi dei test è residuo.
Manifest, esiti e log originali (file locale `evidence/subagent-clarifications-final.json`).

- **S:** ogni messaggio ricostruito, seguito live e notifica automatica contiene
  nomi e stati dei figli non archiviati. La compattazione del padre conserva
  anche incarichi e risultati verificati; quella del figlio resta isolata.
- **B.bis:** file, chat, tool, MCP, KB e configurazione sono copiati alla nascita
  senza messaggi del padre. Nuovi accessi del padre richiedono delega esplicita,
  limitata al livello posseduto: read/write/delete per file e read/message per
  chat. Il ripristino storico non ricrea snapshot mancanti o grant revocati.
- **B.tris:** MCP di accesso file, hook, approvazioni native e richieste MCP
  verificano l'identità prima del callback utente. Una necessità del figlio
  produce `Necessito di ...`, stato Attesa e notifica al padre. Il padre può
  cambiare istruzioni oppure ottenere e delegare l'autorizzazione. Identità
  sconosciute o ambigue restano respinte; la gestione delle task rimane operativa.
- **P.bis:** ricerca nei messaggi archiviati con spinner continuo e risultati
  progressivi, due worker al massimo, annullamento e filtro degli eventi
  obsoleti. I 28 controlli Electron dedicati attraversano preload, IPC, storage,
  worker e dialogo reali in entrambi i temi.

La suite completa precedente contiene 1940 test Python in 155 moduli, con cinque
test saltati e due moduli audio esclusi per dipendenze incompatibili con CPython
3.15. Il solo modulo fallito, `test_file_access_live`, è passato nelle due
successive verifiche corrette. La suite Node completa precedente passa 1302
test. I conteggi mirati sopra sono riesecuzioni, non test aggiunti a quei totali.

Resta conservato il giro intermedio aggregato Python: tre fixture ereditavano
il mock della normalizzazione media dopo un import durante la compattazione.
La verifica conclusiva esegue ogni modulo in un processo distinto, come la
suite completa, e passa senza cambiare le protezioni di produzione.
Il lavoro del subagente interrotto è stato riesaminato e concluso dal padre;
il suo errore originale resta registrato e non è dichiarato un successo nativo.
L'istanza YAAM dell'utente non è stata arrestata o riavviata.

Intervento del 27–28 settembre 2026. I requisiti A–R sono tracciati nella chat
richiedente. L'implementazione usa le primitive native di Codex, Claude,
Grok, Qwen Code e Antigravity. Nessuna istanza YAAM dell'utente è stata
arrestata o riavviata per i test.

## Quarta verifica completata

I task di implementazione rimasti sono conclusi: input Codex originale in
chiaro, compattazione dei figli, reset dei padri Qwen/AGY conservando il lavoro
dei figli e pulizia dell’archivio nei depositi nativi. Le capacità aggiornate
valgono per i processi avviati con questi sorgenti; le condizioni di compatibilità
sono riportate sotto.

**Verifica finale: 1871 test Python in 148 moduli, 1187 test Node e 73 controlli
Electron passati**, con hash invariati durante le tre esecuzioni. Il padre ha
ricontrollato 534 hash delle suite Python/Node e tutti gli hash Electron,
compreso lo schema protobuf. Nessun gruppo processo residuo: 149 gruppi delle
suite e 6 Electron verificati; il gruppo del test offline Electron ha richiesto
la pulizia del wrapper dopo l’uscita 0. Tutte le istanze di prova avevano dati
e profili separati. Manifest finale e giri intermedi (file locale `evidence/subagent-fourth-regressions.json`).

Le limitazioni riportate nei giri precedenti non sono tutte definitive.
Il nuovo trasporto ACP Qwen esegue due rewind conservando processo, sessione
e figli, anche attivi: sei smoke engine/CLI/MCP con modello locale controllato,
91 controlli, hash verificati e nessun processo residuo. Vedere
[Qwen e AGY](qwen-agy-parent-context-followup.md).

Codex accetta il catalogo ufficiale per invocazione con il solo campo
`multi_agent_version` selezionato in v1. L'integrazione YAAM acquisisce
l'incarico originale in chiaro, impone un titolo prima dello spawn e consente
due reset consecutivi dello stesso figlio. Entrambi sono verificati con
inferenza remota, seguiti dal richiamo nativo del padre. L'engine con modello
controllato verifica anche gli MCP e i grant statici:
[integrazione Codex](codex-v1-production.md).
Non viene modificato il profilo globale né il modello scelto. La differenza
tra effort configurato e richiesta HTTP della CLI è documentata nella sonda.

Per gli altri quattro provider il ricambio dell'esecuzione nativa entro la
stessa sottochat è verificato con 116 controlli in otto prove, incluse quattro
riaperture dell'engine. Lo snapshot resta invariato e gli ID ritirati vengono
respinti. Il padre ha ricontrollato rapporti e assenza di 93 gruppi processo:
ricevute (file locale `evidence/native-child-generations-parent-review.json`).
Il salvataggio con padre inattivo è ora integrato e verificato sui quattro
provider: 60 controlli in quattro smoke, con due cicli ciascuno e dodici PID
nativi conclusi. Il checkpoint persistito blocca la ripresa fino all'ACK della
nuova CLI. Rilettura del padre (file locale `evidence/native-child-offline-parent-review.json`).
Anche il percorso offline Codex passa: 12 controlli, due reset sullo stesso
UUID, ripresa dall’utente e tramite la primitiva nativa del nuovo padre.
Il padre ha ricontrollato tre richieste di continuazione e i sei PID:
ricevute offline Codex (file locale `evidence/codex-offline-parent-review.json`).
La UI e i riepiloghi MCP conservano ora
`nativeActiveId`, `nativeGeneration` e `retiredNativeIds`, anche in presenza
di eventi tardivi. Le vecchie generazioni non possono nemmeno ripristinare
stato, risultato o risoluzione precedenti. Il journal che autorizza il ricambio
è riservato all'host. Anche le ricevute Stop/TUI e i file lifecycle nel
runtime sono riservati: 83 test verificano il diniego da tool e MCP,
conservando l’accesso agli artefatti ordinari. Una rollout Codex incompleta, compresi caratteri UTF-8
parziali, lascia intatta l'ultima copia valida e non interrompe la chiusura.

Il parser degli stati Codex v2 riconosce anche i risultati reali tagged
`agent_name`/`agent_status`, con correlazione di chiamata, identità e turno.
La revisione ha riprodotto e corretto l'omissione del primo fix; guard MCP
invariato e 151 test mirati passati: [diagnosi](codex-v2-status-closure.md).

La base stabile passa **1773 test Python in 138 moduli** e **1172 test Node**,
con hash invariati durante ogni suite. Le correzioni successive della
manutenzione offline passano 21 test Node mirati: nessun invio anticipato
del messaggio utente e Stop indirizzato al turno interno corretto. Le prove
Electron passano 65 controlli distinti; gli ultimi quattro attraversano
main, preload, IPC, storage, helper Python, pool e renderer reali con ACK
del provider simulato. Verificano errore, Stop e recupero del testo; tutti
i 23 PID registrati sono conclusi. Altri 43 controlli erano stati ripetuti
dopo la correzione degli eventi obsoleti. Il padre ha verificato l’assenza dei 139 gruppi processo delle suite
e dei 176 gruppi registrati dalle sonde. Le regressioni intermedie fallite
restano documentate. I successivi controlli del padre AGY e
dell’archivio sono riportati di seguito. Evidenze (file locale `evidence/subagent-fourth-regressions.json`).

Il reset del padre AGY è ora integrato nelle nuove sessioni POSIX: due
cicli con due figli, cronologie testuali integrali, permessi statici e
ripresa verificata via MCP. La riapertura dopo interruzione attraversa
pool, runner, storage, engine e CLI reali; il salvataggio del checkpoint
precede la release e il vecchio prompt ricostruito non viene reinviato.
Passano 97 controlli funzionali su 98: resta negativo soltanto il controllo
di uscita spontanea della CLI, chiusa con -9 nel teardown richiesto.
Nessun processo residuo. Il padre ha verificato 60 hash e 34 PID, oltre ai
32 controlli sulle approvazioni native. Vedere [integrazione e limiti](agy-parent-integrated-final.md)
e revisione del padre (file locale `evidence/agy-parent-integrated-parent-review.json`).
Gli import conservano contenuti, ruoli e risultati come storia testuale;
media, history incomplete e import oltre i limiti dichiarati vengono
rifiutati prima della mutazione, senza perdita silenziosa del contesto.

La successiva verifica dell’archivio ha corretto un residuo nel journal delle
generazioni: la cancellazione ora elimina checkpoint, prompt e rollout del
figlio, preservando gli altri figli e i loro snapshot. Il lock nativo copre
rimozione e commit; il journal consente retry dopo un errore. Restano solo
identificativi senza contenuti per respingere scritture e riprese obsolete.
Passano 92 test Python, 83 Node e 7 controlli Electron dedicati; hash
ricontrollati e gruppo processo 66318 assente. Questi controlli mirati
seguono la base stabile sopra e non costituiscono una nuova suite completa.

Un controllo aggiuntivo ha riprodotto la lettura dei transcript di figli
archiviati dalle cartelle native del padre. La revoca ora copre percorsi,
alias, vecchie generazioni, file selezionati e ricerche/copie ricorsive nei
cinque protocolli. Passano 119 regressioni Python e una verifica finale di
7 Python e 7 Node; gli otto hash e l’assenza dei 19 PID sono stati riletti
dal padre. Questa prova attesta la revoca: la rimozione fisica delle copie
native ancora presenti è oggetto dell’ultima integrazione, non viene
confusa con il diniego di lettura.

La revisione della rimozione fisica ha riprodotto e corretto tre problemi:
alias nativi inferiti dal testo del figlio potevano selezionare il padre;
un’append concorrente poteva essere persa durante la riscrittura del log;
una sostituzione del percorso fra verifica e apertura SQLite poteva
indirizzare una scrittura fuori dalla home. Le identità fisiche ora
provengono soltanto dai metadati host. Un lease copre la vita del runtime;
SQLite modifica una copia privata acquisita da descrittori verificati.
Passano regressioni indipendenti su append, alias e sostituzione ABA anche
con runtime fermo. FIFO e crash dopo la rimozione WAL vengono gestiti senza
avviare un provider su una pubblicazione incompleta. Il padre ha verificato
12 hash e 191 PID assenti in `.cache/native-parent-delete-final/report.json`:
134 Python, 30 Node, 27 verifiche dei formati reali e 9 Node finali.
I record correlati Codex/Claude/Qwen/Grok e l’indice Grok sono ripuliti;
la cancellazione di generazioni conservate viene verificata in sequenza.
Un’ulteriore verifica ha chiuso quattro letture residue dei registri misti:
111 test passano; il padre ha ripetuto i quattro casi, verificato gli hash
e l’assenza dei 75 PID. La revoca è immediata anche prima della cancellazione
e conserva artefatti ordinari e cronologie dei figli superstiti. Il
classificatore usato dalla cancellazione fisica non è stato esteso:
riproduzioni prima e dopo (file locale `evidence/native-archive-mixed-access.json`).

Anche i record misti AGY sono ora gestiti: descrittori protobuf estratti dal
pacchetto ufficiale 1.2.12, corrispondenza fra chiamata, UUID e posizione,
conservazione dei fratelli e della prosa autonoma del padre. La prova passa
14 controlli sui file nativi reali; la CLI rilegge la copia pulita ed esce 0,
il dettaglio eliminato è assente sul wire e quello del fratello rimane.
Le copie derivate vengono preparate prima della pubblicazione e il retry è
verificato dopo ogni interruzione, anche ampliando la selezione. Passano
23 test iniziali e, dopo la revisione finale, tutti i 10 test AGY: due chiamate
separate nello stesso turno ordinario si cancellano senza conflitti, mentre
gli envelope host conservano il controllo della correlazione. Il padre ha
verificato hash, ricevute e 16 PID assenti. Vedere [cancellazione AGY](native-agy-delete.md)
e revisione indipendente (file locale `evidence/native-agy-delete-parent-review.json`).
P è completato. Formati sconosciuti, copie divergenti o database ancora in uso
restano esplicitamente pendenti; il diniego di lettura resta attivo e la UI
non dichiara una cancellazione fisica prima della sua conferma.

La ripetizione AGY sul nuovo trasporto TUI ha rilevato tre regressioni: tool
nel checkpoint prima del commit, sottochat orfana da evento anticipato e
output duplicato. I tre difetti sono stati corretti e verificati: il
collector richiede il diniego in ciascuno dei due checkpoint. La race
fra controllo e binding dello scope è corretta in hook e router MCP, con
88 test mirati passati. Le nuove prove TUI passano 21 controlli live e 22
offline, inclusi quattro checkpoint distinti, snapshot invariati, una sola
sottochat e risposta originale presente una volta. Passano anche 60 test
sul parser e il ricambio del figlio. Il padre ha letto l’audit
`.cache/agy-child-tui-fixed-verificabile-audit.json` e verificato gli otto
PID assenti. Gli hash erano stabili durante entrambe le sonde; il journal
delle generazioni è cambiato successivamente per il recupero del padre e
sarà incluso nella regressione finale.
La prova negativa è `.cache/agy-child-tui-verificabile-audit.json` e la
correzione deterministica è documentata nelle
ricevute della barriera (file locale `evidence/native-checkpoint-scope-race.json`).

## Stato della sessione di verifica

Tutti e tre i subagenti hanno restituito risultati finali e le primitive native
li confermano `completed`. Prima della notifica conclusiva, il bridge MCP
conservava o riapriva stati obsoleti e rifiutava alcune risoluzioni; queste
prove negative restano nella ricevuta.

Alla consegna delle notifiche sono stati riletti tramite `read_subagent` i
messaggi disponibili e i risultati di tutti i 12 incarichi. Le assegnazioni
originali dei vecchi record v2 restano cifrate o non esposte: non è stato
ricostruito un input in chiaro. Nessun nuovo lavoro è emerso. Le tre risoluzioni
rimaste hanno ricevuto conferma e la rilettura finale MCP mostra **12 completati
e nessun `needsReview`**. Nessun figlio è stato riavviato, duplicato o archiviato;
l’istanza YAAM è rimasta attiva. Ricevuta aggiornata (file locale `evidence/current-session-subagent-closure.json`).

## Comportamenti implementati

- MCP Python di sistema iniettato nei cinque adattatori; titoli specifici,
  elenco, lettura, controllo e risoluzione con identità native.
- Snapshot persistente di configurazione e autorizzazioni alla creazione;
  deleghe esplicite del padre e allegati dell'utente nella sottochat.
- Quattro stati distinti. Il ritorno nativo passa a **In attesa**; solo una
  risoluzione del padre assegna **Completato**. Un figlio ancora in esecuzione
  non può essere completato né ricevere un resoconto finale anticipato.
- Notifiche emesse dall'host e verifica dei figli sulla sessione del padre.
  Il processo viene mantenuto anche dopo la prima risposta del padre finché
  gli incarichi restano irrisolti. I riepiloghi dei figli pendenti precedono
  la nuova richiesta alla ripresa.
- Sottochat con impostazioni ereditate bloccate, coda, microfono e invio
  programmato; input del padre distinti da quelli dell'utente.
- Archiviazione riservata all'utente, con conferma e solo dopo verifica del
  padre. Consultazione storica senza invio, ricerca nei messaggi e nei
  transcript nativi con due worker, rimozione fisica delle cartelle.
- Transcript nativi completi e snapshot nella cartella della sottochat,
  indipendentemente dall'apertura della sua vista Electron.
- Lettura del riassunto del figlio per impostazione predefinita; originali
  richiedibili esplicitamente. Un cursore salvato dall'host include anche gli
  input e output nativi successivi alla compattazione. La compattazione del
  padre conserva un elenco obbligatorio di nomi, incarichi, stati e risultati.

## Interventi della seconda verifica

- Instradamento degli MCP condivisi con ticket monouso emessi dal hook fidato,
  legati a chiamante, server, strumento e argomenti. Nessun ID dichiarato dal
  modello diventa un'autorizzazione. Codex, Claude e Grok sono verificati
  con figli nativi reali oltre alle fixture concorrenti.
- Task dei figli persistite in uno stato autorevole separato, con revisioni
  e aggiornamenti immediati della sottochat. I salvataggi obsoleti non possono
  reintrodurre task cancellate o alterare quelle del padre.
- Messaggi verso chat esterne già autorizzate instradati nella mailbox con
  sorgente figlio autenticata e credenziale esclusivamente host; padre,
  fratelli e destinatari non autorizzati sono rifiutati.
- Conservazione esatta della busta dell'assegnazione iniziale Codex, incluso
  l'eventuale contenuto cifrato. Il testo descrittivo dell'incarico non viene
  sostituito all'input originale; la disponibilità è indicata esplicitamente.
- Sostituzione del contesto residente del padre Codex, verificata due volte
  sul medesimo PID e thread. Il controllo del figlio originale e il suo
  contesto indipendente rimangono disponibili.
- Commit della compattazione/archiviazione subordinato alla conferma nativa;
  blocco di strumenti e messaggi durante il cambio. Errori dopo un reset o
  nel salvataggio mantengono una barriera di recupero. Snapshot precedenti
  invalidati anche per sessioni inattive.
- Eliminata la race tra archivio e salvataggi della sottochat. Il padre
  archiviato è la fonte autorevole; errori parziali su disco sono distinti
  da un'operazione mai salvata. Un errore di rilascio non è ignorato.
- Stop AGY distingue esplicitamente interruzione reversibile, figlio già
  inattivo e terminazione permanente. Non viene chiamato `terminate_agent`
  per simulare uno Stop riavviabile.

## Estensioni della terza verifica

- Qwen 0.24.1 dispone di due vie native. `PermissionRequest` applica
  `updatedInput`, anche se `PreToolUse` lo ignora. Quando Qwen salta la
  richiesta di approvazione, il primo PreToolUse nega la chiamata e restituisce
  un ticket che soltanto lo stesso chiamante può convalidare al retry.
  L'MCP non può usarlo prima della convalida, neanche con la sua credenziale.
  Il percorso alternativo copre anche `yolo` e `plan`, mantenendo la modalità
  selezionata. I controlli su chiamante, sessione, argomenti, snapshot, revoche
  e archivio precedono l'esecuzione. Una chiamata senza retry resta incompleta
  anche dopo la scadenza del ticket. Le prove per modalità e i messaggi verso
  contatti autorizzati sono descritti nel [rapporto Qwen](qwen-mcp-followup.md).
  In `plan`, padre e figli ricevono il medesimo diniego nativo sui messaggi
  esterni: i grant sono presenti, ma l'azione non è di sola lettura. Nessuna
  chiamata raggiunge il router o il destinatario; i permessi restano invariati.
- Antigravity aggiunge identità e padre nella metadata nativa delle richieste
  MCP. Il nuovo adattatore `antigravity_mcp.py`, collegato al router comune,
  legge quella metadata dall'SDK e ricontrolla snapshot, archivio e confini
  per ogni chiamata. Non richiede un rewrite degli argomenti.
  Le definizioni dinamiche devono ereditare gli hook obbligatori; definizioni
  mancanti, ambigue, collegate e built-in non verificabili vengono rifiutate
  prima dell'invocazione.
- Lo Stop Antigravity può essere riavviabile mediante `PostInvocation`.
  Il controller attende la ricevuta `TERMINAL_CUSTOM_HOOK/fullyIdle`; la
  prova nativa riprende lo stesso UUID con `send_message`. È uno Stop
  cooperativo alla fine dell'invocazione corrente, non un kill permanente.
- Il padre Claude usa `/clear` sul processo esistente, segue il nuovo ID
  nativo e conferma il checkpoint con UUID, echo e risultato attribuiti.
  La [prova dell'engine completo](claude-context-followup.md) verifica due
  reset, lo stesso figlio ripreso, una scrittura negata dal hook e il blocco
  dei followup fino al commit.
- Il padre Grok usa il rewind ACP `conversation_only` e una rilettura della
  cronologia nativa. Il checkpoint richiede conferma prima del salvataggio.
  Corretto anche `resume_from`: i nuovi ID nativi mantengono un solo record
  YAAM e lo snapshot originale. L'audit verifica che una successiva concessione
  al padre non raggiunga il figlio: [rapporto Grok](grok-context-followup.md).
- Il padre Qwen nelle nuove sessioni usa `rewindSession` ACP: due reset
  mantengono processo, sessione e figli anche attivi. Il precedente `/clear`
  stream-json perde il registro dei figli e resta rifiutato in loro presenza.
  La matrice corrente è nel [rapporto Qwen](qwen-agy-parent-context-followup.md).
- Le nuove [sonde Codex](codex-native-followup.md) confermano che disattivare
  il flag `multi_agent_v2` non cambia il protocollo v2 selezionato dal
  catalogo di `gpt-6-astra`. Il rifiuto `canAcceptDirectInput=false` ora
  interrompe il tentativo prima di qualsiasi mutazione.

Le nuove sonde Qwen/Claude/Grok/AGY usano CLI, figli, hook e trasporti reali
con modelli deterministici locali. Verificano il protocollo e i confini;
non vengono presentate come prove di inferenza remota.

## Compatibilità e condizioni operative

| Requisito | Stato osservato | Compatibilità |
| --- | --- | --- |
| C, input Codex originale in chiaro | Implementato sulle nuove sessioni v1; titolo obbligatorio, originale esatto e isolamento verificati. Il protocollo v2 conserva soltanto la busta cifrata. | C completato. Le sessioni v2 preesistenti non vengono migrate. |
| E/R, contesto figlio Codex | Due reset v1 remoti e due reset offline con modello controllato, sullo stesso UUID; seguito nativo e MCP riusciti. | E/R completati nel perimetro documentato; i dati legacy non ripristinabili vengono segnalati. |
| E/R, altri provider | Ricambio e checkpoint offline verificati; AGY corrente passa anche 43 controlli live/offline dopo le tre correzioni TUI, con un diniego distinto per ogni checkpoint. | E/R completati nel perimetro documentato; i dati legacy non ripristinabili restano segnalati. |
| P, contesto padre residente | Reset implementati su Codex/Claude/Grok, Qwen ACP e nuove sessioni AGY TUI POSIX. AGY verifica due figli/due cicli e recupero host, con grant originali e cronologia testuale completa. | P completato: reset e cancellazione selettiva dei registri condivisi verificati. Limiti degli import e dei formati dichiarati nel rapporto AGY; errori e file occupati rimangono pendenti, senza falso successo. |

Il reset riguarda il contesto attivo, non la cancellazione dei metadati remoti
come `thread.preview` né la prosa che appartiene ai messaggi del padre.
L'archivio YAAM revoca comunque i dati e gli strumenti di lettura del figlio.
Le nuove capacità richiedono processi avviati con il codice aggiornato. Le
sessioni legacy non vengono migrate durante l’esecuzione; formati e contenuti
che non consentono una verifica completa vengono rifiutati prima della
mutazione. Le prove con endpoint locali non sono prove di inferenza remota.

## Prove riproducibili

- [Assegnazione Codex](../scripts/smoke_codex_assignment.py): la CLI e il
  figlio reali arrivano a risultati terminali; la busta conservata coincide
  esattamente con il hook. Test finale in `.cache/codex-assignment-final`.
- [Contesto padre Codex](codex-parent-context-smoke.md): due sostituzioni
  riuscite, stesso PID 79164, stesso thread, figlio originale riattivato;
  script e CLI usciti 0 in 77,17 secondi. Riesecuzione finale dopo i controlli
  di recupero: altre due sostituzioni riuscite, PID 11654, uscita 0 in 79,05
  secondi, stesso figlio ancora controllabile.
- [Contesto figlio Codex](codex-child-context-smoke.md): due rifiuti senza
  modificare padre/figlio; riattivazione del figlio riuscita, CLI uscita 0.
  Lo script esce 1 perché la capacità richiesta non è disponibile.
- [Claude/Qwen](native-child-context-claude-qwen.md): initialize riuscita,
  tre controlli non supportati rifiutati, entrambe le CLI uscite 0.
- [AGY](antigravity-followup.md): la nuova prova attraversa engine.chat,
  LiveChatSession, server MCP YAAM e CLI reali con modello locale. Audit
  **22/22**, due figli isolati, Stop host in 1,051 s e ripresa stesso UUID;
  engine e CLI escono 0. Il precedente tentativo con login fallito è
  conservato come prova negativa, superata da questo percorso verificato.
- [Contratto dei checkpoint](native-context-checkpoints.md): sequenza, lock,
  recupero, persistenza e limiti del contesto nativo.
- [Routing MCP](native-mcp-routing.md): protocolli ufficiali, prove e limiti
  di identità e riscrittura per ogni provider.
- [MCP nel figlio Codex reale](codex-native-mcp-smoke.md): un solo figlio,
  19 controlli di audit riusciti, task separate, lettura del transcript
  padre negata, padre legge il risultato e risolve il figlio; unico PID
  90511, script e CLI usciti 0 in 109,37 secondi, nessun processo residuo.
  Questa prova precede il nuovo storage autorevole delle task, verificato
  successivamente con test dedicati e con gli altri provider.
- [MCP nei figli Claude/Grok reali](native-mcp-claude-grok-smoke.md): 19
  controlli per provider riusciti sullo storage autorevole, isolamento del
  padre e risoluzione. Claude termina con CLI 0. Grok produce `end_turn` e
  engine/script 0; la CLI viene poi chiusa dall'engine con -9. Conservati
  anche il primo timeout Grok e il falso negativo iniziale del collector
  Claude, corretto rileggendo le prove senza ripetere la chiamata.

## Regressioni della terza verifica

- Python finale: **1672 test in 130 moduli**, nessun fallimento, con processi
  e directory temporanee isolati e concorrenza tre. Hash dei sorgenti invariati
  durante il giro e nessun gruppo di processi residuo. Il report conserva
  anche i giri precedenti e le regressioni AGY intermedie.
- Node: **1162/1162**, uscita 0, nessun errore o timeout;
  log (file locale `../.cache/subagent-followup-node-final.log`).
  Dopo l'ultima integrazione Qwen sono passati anche i **6/6** controlli
  mirati live e mailbox; nessun sorgente JavaScript cambiato dopo la suite.
- Electron: **59/59**, comprendenti 50 scenari sottochat/archivio/compattazione
  e 9 aggiornamenti task; istanze, profili e directory dati separati.
- Report consolidato con hash (file locale `evidence/subagent-third-regressions.json`).
  Sono conservati anche i giri intermedi falliti: fixture con environment
  ereditato, percorso temporaneo scambiato per policy e fallback AGY legacy.
  Sono stati corretti e le suite ripetute; quei giri non sono conteggiati
  come esiti positivi.
- L'ultimo giro intermedio aveva due errori: la fixture modello non ripeteva
  le nuove challenge Qwen e il report nativo AGY `/usage` non terminava con
  un risultato valido. La fixture è stata corretta; il controllo `/usage`
  è poi passato in 2,396 s. Riesecuzione mirata **11/11**, seguita dal giro
  finale completo riuscito riportato sopra.
- Qwen: **9 smoke completi, 129 controlli**, oltre a **134 test mirati**.
  Le cinque modalità native, due approvazioni che saltano PermissionRequest
  e il caso senza retry hanno tutti l'esito atteso. Il nono smoke verifica
  i tre dinieghi nativi dei messaggi esterni in `plan`, senza consegne.
  La revisione indipendente
  verifica anche 25 combinazioni di modalità e il rifiuto dei token alterati.
  Evidenza di produzione (file locale `evidence/qwen-challenge-production.json`).
- Dopo il rafforzamento del gate AGY è stato ripetuto anche l'intero smoke
  engine/MCP/CLI: **22/22**, incluso Stop e ripresa sullo stesso figlio.
  Evidenza finale (file locale `evidence/antigravity-final-gate-engine.json`).

Le prove native aggiungono controlli che le fixture UI non dimostrano:
22 verifiche engine AGY, 23 verifiche checkpoint/permessi Grok, checkpoint
Claude attribuiti al loro UUID e due checkpoint Qwen con successivo rifiuto
sicuro quando esiste un figlio. Le CLI sono quelle installate; nelle nuove
prove Claude/Grok/Qwen/AGY l'inferenza è fornita da endpoint locali deterministici.

## Regressioni della seconda verifica

- Python: **1561 test in 119 moduli**, processi isolati con concorrenza quattro,
  nessun fallimento. Riepilogo JSON (file locale `../.tmp-native-mcp-suite-20260927-194105/summary.json`).
- Node: **1162/1162**, uscita 0, nessun errore o timeout.
  Log completo (file locale `../.cache/subagent-final-node-1162.log`).
- Electron: **50/50** scenari su sottochat, eliminazione e compattazione, più
  **9/9** controlli dell'aggiornamento delle task nelle sottochat. Profili
  e cartelle dati separati dall'istanza dell'utente.
- I precedenti errori delle fixture Node sono stati corretti senza cambiare
  le protezioni di produzione: filesystem simulato, caricamento del modulo
  task reale, variabili di scope assenti invece che vuote, timeout del test
  di eliminazione. Un giro intermedio già fallito è stato interrotto ed è
  escluso dal risultato finale.

Queste regressioni includono concorrenti salvataggi/archiviazione, conferma e
annullamento del checkpoint, errori di commit, ripetizione/rifiuto dei ticket,
aggiornamenti task tardivi e recapito autenticato nella mailbox. I test
deterministici verificano i contratti implementati; le condizioni operative della tabella
sopra restano valide anche quando le regressioni passano. Nessuna istanza YAAM
dell'utente è stata arrestata o riavviata.

Le fonti primarie e le versioni CLI sono in
[subagent-providers.md](subagent-providers.md); i confini delle autorizzazioni
in [subagent-isolation.md](subagent-isolation.md).
