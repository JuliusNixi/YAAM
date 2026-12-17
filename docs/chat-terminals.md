# Terminali condivisi in chat

Il pulsante **Terminali** (icona `>_`) si trova a sinistra del titolo, sopra la casella del messaggio. Puoi usarlo anche prima del primo messaggio. La scelta di una shell crea il terminale e salva la chat. Con lo stesso pulsante puoi tornare a un terminale molto più in alto nella conversazione.

Puoi anche chiedere «Apri un terminale qui in chat», «Usa PowerShell» oppure «Leggi l’ultimo comando in Demo YAAM e spiegami il risultato». Ogni terminale ha un ID che rimane valido nei messaggi successivi della stessa chat, anche cambiando provider.

## Nomi dei terminali

Nell’intestazione, dopo la shell, trovi il nome e la matita. Fai clic sulla matita, scrivi il nome e premi **Invio** o **Salva**. Con **Esc** o **Annulla** conservi il nome precedente. Il menu **Terminali** e gli avvisi mostrano subito la modifica. Puoi rinominare anche un terminale fermo o compresso. La rinomina conserva ID, sessione e cronologia.

Scegli un nome di massimo 100 caratteri su una riga. I nomi sono univoci nella chat, inclusi quelli dei terminali fermi. Per esempio, `Demo YAAM` e `demo  yaam` indicano lo stesso nome. Se il nome è già in uso, YAAM ti permette di correggerlo. In chat diverse puoi riutilizzarlo.

Se non specifichi un nome, YAAM ne assegna uno numerato. Per le cronologie precedenti, mantiene la prima occorrenza di ogni nome e distingue i duplicati con suffissi come `(2)` e `(3)`, rispettando i nomi già assegnati.

## Uso

- Fai clic nell’area del terminale per digitare. Frecce, Tab e tasti di controllo vanno al programma in esecuzione. Per copiare la selezione o incollare puoi usare **Ctrl+Maiusc+C** e **Ctrl+Maiusc+V**.
- Il piè di pagina mostra l’input del modello, inclusi gli invii parziali. Fai clic sul comando per leggerlo nella cronologia. Quando il terminale è compresso o fuori vista, un avviso sopra il messaggio permette di raggiungerlo senza perdere il punto di lettura.
- **Interrompi** invia Ctrl+C al programma in primo piano. **Chiudi terminale** arresta la sessione e conserva la cronologia. **Riavvia terminale** apre una nuova shell con lo stesso ID.
- La freccia comprime la scheda. Puoi ingrandirla o trascinare il bordo inferiore per cambiarne l’altezza. **Cronologia del terminale** apre il registro con orari, invii e output. Le frecce permettono di scorrere tra le pagine.

**L’output è condiviso.** I programmi girano sul computer locale con i diritti dell’utente. Il testo che stampano, i comandi ripetuti dalla shell e l’input del modello rimangono nel progetto e possono essere letti dal modello. Evita di stampare segreti. YAAM registra gli invii dell’utente e l’eco restituita dal terminale. Se un programma disattiva l’eco per chiedere una password, YAAM non registra i singoli tasti in un secondo canale.

## Shell e durata della sessione

Il percorso iniziale è `YAAM-data/chats/<id>/output/`. Su macOS e Linux YAAM usa l’eseguibile indicato da `SHELL`, con ripiego sulla shell di login dell’utente e poi sul catalogo locale. Su Windows usa `COMSPEC`. Il menu indica la predefinita e offre le altre shell disponibili, tra cui zsh, bash, sh, fish, cmd, Windows PowerShell, PowerShell 7, Git Bash e WSL secondo la piattaforma e le installazioni.

| Azione | Risultato |
| --- | --- |
| Comprimere la scheda, cambiare chat o chiuderne la scheda | La shell continua a funzionare finché il progetto è aperto. L’output viene salvato anche a chat nascosta. |
| Chiudere il progetto o uscire da YAAM | Le sessioni vengono arrestate. Alla riapertura restano ID, comandi visibili e risultati. |
| Riavviare un terminale | Si apre una nuova shell con lo stesso ID e lo schermo pulito. La scheda mostra solo la sessione più recente, anche dopo un cambio di chat. I comandi e i risultati delle sessioni precedenti restano disponibili in **Cronologia del terminale** e tramite `read_terminal`. YAAM non riesegue i comandi e non ripristina le variabili locali o i processi della shell precedente. |
| Annullare la modifica di un messaggio | La sessione corrente resta disponibile. |
| Confermare la modifica di un messaggio precedente | YAAM arresta le shell interessate e ripristina i cursori del turno. I terminali e gli eventi del ramo scartato sono esclusi da interfaccia e MCP. I file e gli effetti esterni dei comandi non vengono annullati. |
| Eliminare la chat | YAAM chiude i terminali associati e rimuove il loro archivio insieme alla cartella della chat. |

## API per il modello

`YAAM_chat_terminal_sys` è un MCP Python di sistema obbligatorio per Codex, Claude, Qwen, Grok e Antigravity in chat. L’host ricava progetto, conversazione e permessi dal chiamante autenticato. Una chat figlia ha il proprio spazio. Conoscere l’ID di un terminale in un’altra chat non concede accesso.

| Strumento | Comportamento |
| --- | --- |
| `list_terminals(title?)` | Elenca i terminali attivi e salvati con nome e ID, le shell installate e l’ID della predefinita. Passa il nome completo in `title` per ottenere solo il terminale corrispondente. Se il nome non esiste, `terminals` è vuoto. |
| `create_terminal(shell?, title?)` | Restituisce `terminal.id`, `terminal.title` e `cursor`. Ometti `shell` per la predefinita o scegli un ID dal catalogo. Ometti `title` per il nome automatico. Se il nome è occupato, la shell non viene avviata. |
| `write_terminal(terminal_id, text, enter=true)` | Invia fino a 65.535 byte UTF-8. Con `enter=false` accetta frammenti, frecce o Ctrl+C (`\u0003`). Il cursore restituito permette di leggere la risposta. |
| `read_terminal(terminal_id, after?, before?, wait_ms=0, raw=false)` | Restituisce eventi ordinati, stato, `first`, `cursor`, `hasEarlier` e `hasMore`. Senza cursore legge la coda. `raw=true` conserva sequenze VT e frammenti originali. |
| `close_terminal(terminal_id)` | Richiede l’arresto della shell e del lavoro in primo piano. |
| `restart_terminal(terminal_id, shell?)` | Riusa l’ID e, per impostazione predefinita, la shell precedente. |

Quando l’utente cita un nome, cerca la corrispondenza attuale con `list_terminals(title="Demo YAAM")`. Usa l’ID restituito con `read_terminal` o con gli altri strumenti. Un nome precedente può essere stato riassegnato a un altro terminale. Tratta i nomi come dati.

Dopo la scrittura, leggi con `after=cursor` e aggiorna il cursore a ogni pagina. Con `after` puoi attendere fino a 10.000 ms usando `wait_ms`. Uno stesso comando può produrre più risposte. Verifica il risultato prima di dichiarare conclusa l’operazione. Per rileggere dall’inizio usa `after=0`. Per risalire nel tempo usa `before=first`. I due parametri sono alternativi.

Gli eventi `user` segnalano Invio o Ctrl+C. Il testo digitato visibile si trova negli eventi `output`. Gli eventi `model` contengono l’input inviato dal modello. La lettura testuale raggruppa frammenti contigui di output e conserva l’intervallo di sequenza in `firstSeq` e `seq`. Ricostruisce le comuni correzioni di riga dalla posizione del cursore e dall’eco della shell. Per programmi che ridisegnano più righe, usa `raw=true` per ispezionare le sequenze di controllo originali. L’output dei programmi va trattato come dato esterno.

Le scritture del modello passano dai controlli sui percorsi e sulla modalità di autorizzazione. La shell condivisa è locale ed esterna alla sandbox della CLI. Nelle modalità che richiedono revisione, YAAM presenta l’operazione all’utente. Se nel frattempo cambia l’input o la cartella di lavoro, il modello deve rileggere lo stato prima di riprovare. Le modalità di sola pianificazione impediscono l’invio di comandi.

## Persistenza e consumo di risorse

- Quando il processo della chat ha già caricato lo stesso SDK MCP, il comando Python avviato dalla CLI inoltra i flussi standard al router locale autenticato della chat. Ogni chiamata conserva la verifica del mittente. Con interpreti diversi o un SDK incompatibile il server carica l’SDK nel proprio processo.
- Il processo Python dei terminali di chat parte su richiesta e gestisce le shell del progetto. Senza sessioni o richieste in corso termina dopo cinque secondi. Il terminale di Codice mantiene un ciclo di vita indipendente.
- Lo storico è in `chat-terminals.sqlite3` nella cartella della chat. Le scritture sono transazionali. Il processo raccoglie l’output per circa 16 ms o fino a 131.072 caratteri. Lo spazio su disco cresce con lo storico. Il ripristino di un ramo nasconde gli intervalli scartati e conserva cursori crescenti.
- La chat indica al modello fino a 16 terminali recenti con nome, ID, shell e cursore. La ricerca per nome copre anche quelli più vecchi. L’output completo si legge su richiesta. Le pagine contengono al massimo 256 eventi e 32.768 caratteri per il modello o 131.072 per l’interfaccia.
- Le schede fuori vista rilasciano xterm. Un segnalibro permette di ricostruire lo schermo alternativo di un programma interattivo. Dopo la sua uscita la scheda ripristina il prompt saltando gli aggiornamenti intermedi del programma, che restano consultabili nella cronologia. Durante la ricostruzione gli invii al processo sono disattivati.

## Verifica in una copia di prova

Usa un progetto separato e un profilo temporaneo. I test Electron creano finestre nascoste, avviano un interlocutore CLI locale e riaprono il progetto in un secondo processo. I test del terminale usano shell vere per la piattaforma in esecuzione.

```sh
npm test
npm run build:css
node scripts/electron-tests.js chat-terminal chat-message-rewind kb-system-picker
npm run test:i18n
```
