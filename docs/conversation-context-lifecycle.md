# Ricostruzione del contesto e durata delle CLI

Verifica e aggiornamento: 6 dicembre 2026.

YAAM conserva lo stato della conversazione nei propri file. Quando non esiste
un processo compatibile ancora attivo, avvia una nuova CLI con provider,
modello ed effort selezionati e costruisce il prompt dal proprio archivio.
Il nuovo avvio non riprende automaticamente una vecchia sessione nativa.
Claude usa `--no-session-persistence`. Codex avvia un nuovo `thread/start`:
le trasformazioni di solo testo usano `ephemeral: true`; le chat con storico
paginato e checkpoint dei subagenti richiedono un rollout nel `CODEX_HOME`
privato del singolo processo. Questo profilo temporaneo viene eliminato alla
chiusura, senza scrivere lo storico nel client personale. Anche Grok, Qwen e
Antigravity usano profili temporanei isolati. Le normali sessioni non vengono
riprese dopo l'uscita; il contesto durevole rimane nei file YAAM.

## Contesto ricostruito

| Requisito | Comportamento |
| --- | --- |
| A | Un nuovo processo riceve il contesto YAAM e la configurazione corrente; un processo compatibile nella finestra di attività riceve un follow-up. |
| B | Lo storico include i messaggi utente e le risposte dell'assistente. Il campo persistente `contextAnswer` separa la risposta conclusiva dalla trascrizione mostrata nell'interfaccia, escludendo ragionamenti, commenti intermedi e attività dei tool. Le trascrizioni precedenti conservano un percorso di compatibilità. |
| C | I tag delle chat mantengono identità e metadati, anche se i messaggi originali sono stati compattati. |
| D | Gli allegati e i file prodotti restano riferimenti a percorsi originali. L'engine aggiunge l'inventario dei file accessibili in output, tmp e media e quelli nel registro delle creazioni, senza leggerne il contenuto. |
| E | Il MCP dei task reinserisce la lista persistente, inclusi task completati, titoli, gruppi e assegnazioni. |
| F | I permessi di file e chat vengono ricostruiti dallo stato persistente. I riferimenti storici della KB non rinnovano un permesso revocato; una nuova selezione esplicita dell'utente può concederlo nuovamente. |
| G | Il contesto automatico contiene solo identità, titolo, stato e metadati operativi dei subagenti. Messaggi, risultati, attività e diagnostica restano consultabili con i MCP espliciti. Anche la compattazione applica questa separazione. |
| H | Il registro delle creazioni ripristina identità, tag e titolo delle chat create da questa conversazione. La titolarità permette gestione, messaggi e lettura tramite `read_chat_messages`, senza includere automaticamente i contenuti delle altre chat. |
| I, corrispondenza | I messaggi scambiati con altre chat vengono inclusi integralmente, con direzione, identità e stato. Non si applica più il precedente troncamento implicito a 16/64 kB. |
| I, compattazione | Un checkpoint valido sostituisce i messaggi coperti; si aggiungono i messaggi successivi. Gli ID della corrispondenza già riassunta vengono salvati nel checkpoint, evitando duplicazioni. Un checkpoint invalido non elimina corrispondenza né eredita vecchi ID di copertura. |
| L | I collegamenti KB a file, cartelle e MCP sopravvivono tra i messaggi e alla compattazione; i server MCP selezionati restano nella configurazione delle invocazioni successive. |
| M | Provider, modello, effort, modifica dei permessi e i due pulsanti di compattazione rimangono bloccati fino all'effettiva chiusura della CLI, compresi i cinque minuti dopo la risposta. I pannelli restano consultabili; le opzioni dei permessi e la rimozione degli accessi sono in sola lettura. I subagenti conservano i permessi ereditati. |
| N | Dopo la chiusura, ogni cambio di configurazione viene passato al nuovo processo insieme al contesto YAAM ricostruito, inclusi checkpoint e messaggi successivi. |

## Finestra di cinque minuti e coda

Il timeout ordinario di inattività è **300 secondi**, misurato dalla fine del
turno. Un follow-up entro questa finestra riusa il processo e la sua sessione
in memoria. Alla scadenza il processo termina; il messaggio successivo crea
un nuovo processo e riceve il contesto ricostruito.

La coda non sospesa invia il messaggio successivo alla fine della risposta.
L'invio forzato durante una risposta usa il percorso di follow-up immediato
del processo attivo. I controlli esistenti impediscono di riutilizzare una CLI
con configurazione incompatibile e mantengono le protezioni per subagenti
irrisolti, attività in background, coda esplicitamente sospesa e mutazioni
del contesto ancora in corso.

Punti principali: `src/renderer/js/chat-context.js`, `chat-messaging.js` e
`chat.js`; `src/main/live-chat-runner.js` e `chat-storage.js`;
`engine/conversation_context.py`, `chat_scope.py`, `live_chat.py`,
`live_provider.py`, `stream.py`, `codex_permissions.py` e `permission_clis.py`.

## Verifica

### Controllo del 6 dicembre 2026

La verifica A–N ha confermato i percorsi esistenti di ricostruzione e isolamento.
La correzione funzionale riguarda M: i permessi e i due pulsanti di
compattazione restano bloccati durante l'attesa; il runner non accetta più
un cambio di permessi come motivo per riavviare una sessione ancora aperta.
Le descrizioni dei controlli spiegano il blocco in italiano e inglese.

Prove eseguite su directory, progetti, profili Electron e processi separati,
con peer CLI sintetici e senza richieste ai servizi LLM:

- **370 test Python superati**: 270 su ricostruzione, permessi, isolamento,
  task, subagenti, trasporti e follow-up; altri 100 su Qwen, Antigravity,
  risposte finali e contratti di isolamento.
- **175 test Node superati** su ricostruzione, memorizzazione, corrispondenza,
  gestione delle chat, runner, coda e compattazione.
- **123 controlli Electron superati**: 17 sulle impostazioni di sessione,
  27 sui permessi, 1 nell'applicazione completa per il blocco dei permessi,
  27 sul contesto dei provider, 11 sui follow-up, 6 sulla coda reale e
  34 sulla compattazione.
- Prova temporale con il timeout di produzione: stesso processo dopo un
  follow-up, ancora vivo a 294 secondi, chiuso dopo **300.253 ms** di
  inattività; il messaggio successivo avvia nuovi PID engine e CLI.

Sono state aggiornate aspettative precedenti che consentivano la modifica
dei permessi o la compattazione a CLI inattiva ma aperta. Altre due fixture
ora rispettano il comportamento già presente: un subagente di un processo
terminato richiede revisione e un allegato delegato non permette di modificare
direttamente i file interni di un'altra chat. Il test di integrazione della
compattazione usa il Python YAAM, con le dipendenze dell'engine, invece del
Python di sistema.

L'audit generale delle traduzioni resta non superato per chiavi mancanti o
obsolete preesistenti. Due test in `chat-i18n.test.js` cercano ancora il vecchio
namespace `translations` per View e dettatura. Questi problemi non sono stati
estesi alle correzioni del ciclo di vita; le nuove stringhe hanno entrambe le
traduzioni. Non è stato riavviato il progetto che ospitava questa verifica.

### Verifiche precedenti M–N

Il renderer conserva il riferimento alla sessione aperta anche dopo la risposta
finale, oltre il normale tempo di conservazione degli eventi e passando ad altre
chat. Il blocco protegge anche i gestori dei controlli, le modifiche ricevute tramite MCP e il ripristino di vecchie voci della
coda. I follow-up ordinari e forzati mantengono la stessa configurazione.

Il runner segnala l'apertura e conferma la chiusura solo dopo la terminazione e
la pulizia del processo: un evento di chiusura anticipato del protocollo non
sblocca provider, modello ed effort. Gli errori di avvio rilasciano il blocco.
Un cambio di permessi durante l'attesa viene rifiutato anche dal runner:
non chiude anticipatamente la CLI e non crea un processo sostitutivo.
Dopo la chiusura, il turno successivo avvia un nuovo processo con il contesto
YAAM e i permessi scelti. I gestori dei pulsanti di compattazione verificano
la sessione aperta anche se ricevono un evento sintetico.
Le query del pool distinguono la risposta in corso dalla sessione
ancora aperta durante l'attesa.

Per il punto N il percorso di ricostruzione era già presente. I nuovi test
verificano separatamente provider, modello, effort e permessi: il nuovo input
conserva checkpoint, risposte finali successive, allegati, tag, KB e task ed
esclude messaggi coperti dal checkpoint, contenuti intermedi e attività dei tool.

Verifiche dedicate: `tests/chat-session-settings.electron.cjs`,
`tests/live-chat-runner.test.js`, `tests/chat-manage.test.js` e la prova temporale
`scripts/check-chat-five-minute-session.cjs`. Quest'ultima controlla anche il
blocco durante l'attesa e il nuovo processo con modello, effort e permessi
modificati dopo la scadenza. Tutte le prove usano processi isolati e provider
sintetici; non richiedono richieste a servizi LLM esterni.

Risultati delle suite per M–N: **96 test Node**, **7 test Python** e **59
controlli Electron** superati (12 sui selettori e la ricostruzione, 20 sui
permessi, 24 sul contesto dei provider, 3 sulla coda nell'applicazione reale
isolata). Le vecchie aspettative che consentivano cambi di configurazione a
turno attivo sono state aggiornate al requisito M.

La prova temporale conclusiva ha superato tutti e cinque i controlli: stesso
PID dopo il follow-up, configurazione bloccata dopo la risposta, processo vivo
a 294 secondi, chiusura dopo **300.205 ms** di inattività e nuovi processi engine
e CLI con modello `synthetic`, effort `low` e permessi
`openai:never:read-only:user` al messaggio successivo.

### Verifica iniziale A–L

Le prove usano processi e directory temporanee separati. Nessuna istanza
YAAM dell'utente è stata fermata o riavviata.

- Suite Python completa: **1.925 test passati** (`node scripts/python-tests.js`).
- Suite Node completa: **1.261 test eseguiti**, 1.257 passati al primo giro
  finale. I quattro fallimenti riguardavano un'aspettativa della compattazione
  e tre aspettative obsolete sul timeout dei suggerimenti di scrittura.
  Dopo le correzioni, i cinque file interessati dalla verifica conclusiva
  passano **93/93**: `chat-compaction`, `conversation-reconstruction`,
  `chat-messaging`, `chat-storage` e `new-provider-surfaces`.
- Renderer Electron isolati: **33** controlli di compattazione, **24** sul
  contesto dei cinque provider e **3** sulla coda, tutti passati.
- `tests/test_conversation_reconstruction.py`: **7 test passati**, inclusi
  riferimenti senza lettura dei contenuti, proprietà delle chat, sessione
  Claude effimera, permessi revocati, timeout e separazione della risposta.
- `scripts/check-chat-five-minute-session.cjs`: runner principale e engine
  Python reali con peer CLI sintetico. Stesso PID nativo dopo il follow-up,
  processo vivo dopo 294 secondi di inattività, uscita dopo **300.253 ms** e
  nuovi PID engine/CLI al messaggio successivo. Tutti e quattro i controlli
  passano. La prova non misura risposte di un servizio LLM esterno.

Il test temporale dura oltre cinque minuti intenzionalmente e non fa parte
della suite rapida. Si esegue dalla radice con
`node scripts/check-chat-five-minute-session.cjs`.
