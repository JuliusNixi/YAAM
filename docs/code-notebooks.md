# Notebook nella sezione Code

## Kernel in Docker o su un server Jupyter

Nel notebook aperto in **Code**, premi **⚙ → Modalità di esecuzione → Server Jupyter (Docker / remoto)**.
Inserisci l’indirizzo del server, per esempio `http://localhost:8888`, oppure incolla il link completo del notebook:

```text
http://localhost:8888/notebooks/ocaml/01_OCaml%20-%20Primo%20Sguardo.ipynb
```

Il link viene convertito nel server `http://localhost:8888/` e nella cartella di lavoro `ocaml`.
Sono riconosciuti anche i link JupyterLab `/lab/tree/...` e i server pubblicati sotto un prefisso di percorso.
La cartella è relativa alla radice di Jupyter, deve esistere sul server e può essere indicata esplicitamente.
Un campo vuoto usa la radice del server (oppure la cartella ricavata dal link).

Se Jupyter richiede un token, incollalo nel campo dedicato; viene riconosciuto anche `?token=...` nell’URL.
Il token è salvato cifrato tramite il portachiavi del sistema, separato dall’URL, e non viene scritto nel `.ipynb`.
Le impostazioni con un token cifrato non sono trasferibili su un altro computer senza reinserirlo.
Non sono supportati login con password/form o certificati TLS non attendibili.

Premi **Verifica connessione**, poi **Applica** e scegli **OCaml default** nella barra del notebook.
L’elenco mostra i kernel installati nel container. Le celle condividono variabili; sono disponibili input,
output ricchi, interruzione, riavvio e arresto. Questa modalità non richiede Python o OCaml installati sul Mac.
Il container deve essere in esecuzione e la porta Jupyter deve essere pubblicata sull’host.

YAAM avvia un kernel dedicato: non si collega alla sessione già aperta nel browser e non ne eredita le variabili.
Chiudendo il notebook o il progetto, o ricaricando la pagina, viene eliminato solo il kernel creato da YAAM.
Una perdita di connessione viene segnalata e l’esecuzione successiva avvia un nuovo kernel.
Se il server non è raggiungibile durante l’arresto, controllare i kernel rimasti nella pagina Jupyter.

Il file aperto in Code si salva nel progetto YAAM. Incollare il link nelle impostazioni configura l’esecuzione:
non importa né sincronizza il notebook remoto. Per usare quel documento in Code, scaricalo da Jupyter e importalo
nel progetto. I file letti/scritti dalle celle sono nel container; per condividerli col Mac serve un volume Docker.

Il trasporto usa le [API REST Jupyter](https://jupyter-server.readthedocs.io/en/latest/developers/rest-api.html)
e il [protocollo WebSocket standard](https://jupyter-server.readthedocs.io/en/latest/developers/websocket-protocols.html),
gestendo token e XSRF senza cambiare la configurazione del server.

I test del trasporto sono inclusi in `npm run test:notebooks`. Per provare anche l’interfaccia con un server reale
dotato di OCaml, Python e cartella `ocaml` (crea e arresta kernel propri):

```sh
YAAM_JUPYTER_TEST_URL=http://localhost:8888 npm run test:notebooks
```

Su Apple Silicon, alcune versioni di Rosetta possono bloccare Jupyter quando crea un secondo processo
dopo aver aperto i socket ZeroMQ: il container resta acceso ma anche le API HTTP smettono di rispondere.
Il comportamento è stato riprodotto con l’immagine AMD64 `paradigmi/paradigmi`; aggiornare soltanto
`pyzmq` da 22.2.1 a 25.1.2 non lo ha risolto. È coerente con la
[segnalazione Rosetta/Python](https://github.com/apple/container/issues/966).
In questo caso disattivare **Use Rosetta for x86_64/amd64 emulation** in Docker Desktop e applicare
il riavvio, oppure usare un’immagine ARM64. Il riavvio interrompe i container e perde lo stato in memoria
dei kernel: salvare prima il lavoro. YAAM non cambia automaticamente queste impostazioni.

Apri un file `.ipynb` dall’esplora file di **Codice**. Il notebook compare nello
stesso sistema di pannelli degli altri file. **Nuovo file** con un nome che termina
in `.ipynb` crea un notebook valido; il trascinamento dall’esterno permette di
importare notebook esistenti nella cartella `codebase`.

## Celle e salvataggio

Il notebook appare come un documento continuo, anche in presentazione: bordi
e pulsante **⋯** compaiono passando il mouse sulla cella, senza spostare il testo.
Premi **⋯** in alto a destra per espandere la barra completa e premi di nuovo
per richiuderla. Ogni cella si espande indipendentemente. I comandi restano
raggiungibili con Tab e visibili sui dispositivi senza hover; le scorciatoie
di esecuzione restano disponibili.
I collegamenti HTML `<a href="…">…</a>` nelle celle Markdown, anche con tag
maiuscoli, vengono mostrati come link cliccabili. Il codice letterale resta testo.
Sono supportati anche i colori dei tag `<font color="red">…</font>`, con nomi
di colore o valori esadecimali, nella vista normale e in presentazione. Il testo
mantiene la formattazione Markdown e le formule; gli esempi di codice restano
letterali e il sorgente del notebook non viene riscritto dalla visualizzazione.

Le immagini Markdown possono essere incorporate come allegati oppure riferite
con percorsi relativi al notebook, ad esempio `![Lista3](images/Lista3.png)`.
È supportato anche il prefisso `files/` di Jupyter: se non esiste una cartella
`files`, `files/images/Lista3.png` carica `images/Lista3.png`. Importa quindi
anche la cartella delle immagini. Il caricamento è asincrono, funziona anche
nelle slide e non modifica il `.ipynb`. I file devono rimanere nella `codebase`
del progetto ed essere immagini di massimo 10 MB; URL remoti e percorsi
assoluti non vengono caricati automaticamente.

## Ricerca nel notebook

Premi **Ctrl/Cmd+F** fuori dalla modifica di una cella per cercare nel testo
sorgente di **tutte le celle**, anche quelle fuori schermo. La barra mostra
il conteggio: **Invio** passa al risultato successivo, **Shift+Invio** al
precedente; sono disponibili anche i pulsanti freccia. La ricerca non distingue
maiuscole e minuscole. **Esc** chiude la ricerca senza entrare in modifica.

Il testo Markdown viene evidenziato nell’anteprima quando possibile. Cercando
sintassi o indirizzi presenti soltanto nel sorgente, viene mostrato temporaneamente
il sorgente della cella; l’anteprima torna passando a un altro risultato o
chiudendo la ricerca. Entrare nell’editor conserva invece la modifica della cella.
Gli output delle esecuzioni e i metadati non fanno parte di questa ricerca.

Durante la modifica di una cella **Ctrl/Cmd+F** mantiene la ricerca locale di
Monaco. Fuori dalla modifica funziona anche in presentazione, passando alla
slide del risultato; un risultato in note o celle escluse dalla presentazione
riporta alla vista completa. Il primo **Esc** chiude la ricerca, senza uscire
dalla presentazione. La vista JSON mantiene la ricerca dell’editor di testo.

## Formule nelle celle Markdown

Le macro LaTeX definite nelle formule (`\newcommand`, `\def`, `\gdef` e simili)
sono disponibili nelle formule successive della stessa cella e delle celle seguenti,
anche in presentazione. Le definizioni seguono l’ordine delle celle: modificarle,
spostarle o eliminarle aggiorna le anteprime dipendenti. Ogni notebook mantiene
il proprio contesto; il caricamento delle celle fuori schermo non cambia il risultato.

È riconosciuto anche `\mbox{…}` per il testo nelle formule. Le parentesi Markdown
di un titolo come `**Definizione \[Encoding $\lambda$-calcolo\].**` conservano
il grassetto e la formula interna. Il sorgente del notebook resta invariato.

## Evidenziazione della sintassi

Le celle di codice hanno evidenziazione della sintassi automatica, anche in
presentazione e senza avviare il kernel. Il linguaggio viene ricavato dai metadati
del notebook o dalle impostazioni dell’interprete/compilatore. Sono riconosciuti
anche alias come `python3`, `C++`, `C#`, `js` e `bash`, i nomi CodeMirror e i MIME.
Sono disponibili i linguaggi dell’editor (fra cui Python, JavaScript/TypeScript,
C/C++, C#, Java, Go, Rust, Ruby, PHP, Swift, Kotlin, R, Julia, SQL e shell) e
**OCaml**, con commenti annidati, stringhe, caratteri, variabili di tipo e moduli.
Cambiare linguaggio nelle impostazioni o selezionare un altro kernel aggiorna
i colori conservando il testo e la cronologia di annullamento delle celle.

## Presentazione

Premi **Presenta notebook** nella barra del notebook. La presentazione occupa
tutta la finestra YAAM e nasconde gli altri pannelli. **Slide precedente** e
**Slide successiva**, le frecce sinistra/destra e `PageUp`/`PageDown` cambiano
slide o rivelano i frammenti. La rotella scorre i contenuti lunghi e, raggiunto
il bordo, permette di passare alla slide o al frammento seguente/precedente.
Le frecce continuano a muovere il cursore quando scrivi nell’editor.

Le celle consecutive vengono raggruppate automaticamente finché entrano
nello spazio disponibile, anche quando il notebook contiene separatori
`slide` o `subslide`. L’impaginazione si adatta alla finestra e alle variazioni
di altezza di codice, immagini e output. Una cella più alta della schermata
occupa una pagina scorrevole. I metadati `fragment` mantengono la comparsa
progressiva; `notes` e `skip` restano esclusi. La vista non modifica i metadati.

**Esegui slide** esegue in ordine le celle di codice già visibili, fermandosi
al primo errore; i frammenti non ancora rivelati non vengono eseguiti.
Puoi anche modificare ed eseguire una singola cella con **⋯ → Esegui cella** o
`Ctrl/Cmd+Enter`. `Shift+Enter` passa alla successiva cella della presentazione.
Input, output, **Interrompi kernel** e **Salva** funzionano anche qui, con lo
stesso kernel locale o Docker e le stesse variabili della vista normale.

Premi **Esci dalla presentazione** oppure `Esc` fuori dall’editor di una cella
per ripristinare i pannelli e la posizione di scorrimento originale. Durante
la modifica, il primo `Esc` esce dall’editing e il secondo dalla presentazione.
Modifiche e risultati restano nel notebook.

## Modifica del notebook

I notebook lunghi caricano gli editor delle celle vicine alla zona visibile.
Scorrere il documento conserva testo, selezione e annullamenti; aggiungere o spostare
una cella riutilizza gli editor delle altre celle. I test automatici comprendono
un notebook di 200 celle, con limiti sul numero di editor e sui blocchi dell’interfaccia.

- Celle di codice, Markdown e raw, con editor Monaco e anteprima Markdown con
  formule e immagini incorporate negli allegati della cella.
- Aggiunta, duplicazione, spostamento, eliminazione e cambio del tipo di cella.
- **Aggiungi cella codice** e **Aggiungi cella testo / immagini** inseriscono sotto
  la cella selezionata; gli stessi comandi sono disponibili nella barra di ciascuna
  cella. Il pulsante **Elimina cella** rimuove la cella, recuperabile con **Annulla**.
- Le celle **Testo / immagini (Markdown)** si modificano con **Modifica cella**
  o doppio clic sull’anteprima. **Inserisci immagine**, incolla o trascinamento
  incorporano PNG, JPEG, GIF, WebP e SVG fino a 10 MB nell’allegato della cella,
  senza dipendenze dal percorso originale. **Esegui cella** mostra l’anteprima.
- **Annulla** e **Ripristina** per le modifiche del documento, oltre all’undo dell’editor
  di ciascuna cella.
- `Esc` esce dalla modifica della cella conservando il testo inserito e la cronologia
  di annullamento; nelle celle Markdown torna all’anteprima. Se sono aperti
  suggerimenti o ricerca, il primo `Esc` li chiude. Il salvataggio resta separato.
- **Salva** o `Ctrl/Cmd+S` salva codice, metadati e output nello stesso `.ipynb`.
  La protezione dai conflitti su disco e l’avviso per modifiche non salvate sono
  quelli già usati da Code. I campi sconosciuti e i bundle MIME rimangono nel file.
- **Modifica JSON del notebook** permette di intervenire sul documento completo.
  Un file malformato o di una versione diversa da nbformat 4 si apre nell’editor
  testuale. Salvando una riparazione valida si passa alla vista a celle.

Aprire un notebook non esegue il codice. Cambiare file conserva le modifiche e
il kernel del notebook. Chiudere il pannello termina quel kernel; la chiusura del
progetto, la navigazione o la perdita del renderer terminano i kernel della pagina.
I pannelli vengono ripristinati alla riapertura del progetto, con kernel arrestati.

## Esecuzione e interazione

**Esegui cella**, `Ctrl/Cmd+Enter` o `Shift+Enter` eseguono la cella; `Shift+Enter`
passa poi alla successiva, aggiungendone una se serve. **Esegui tutte le celle**
segue l’ordine del notebook e si ferma al primo errore. Il kernel mantiene le
variabili tra esecuzioni ed è separato da quelli degli altri notebook. La sua
directory di lavoro iniziale è la cartella che contiene il file.

Il menu del kernel elenca i kernelspec Jupyter disponibili nell’ambiente di YAAM.
Si possono aggiornare l’elenco, interrompere l’esecuzione, riavviare il kernel
(azzerando le variabili) o arrestarlo. Le richieste `input()` e `getpass()`
compaiono sotto la cella, con campo mascherato per le password.

### Interprete o compilatore personalizzato

La rotellina **⚙** nella barra del notebook apre **Impostazioni di esecuzione del
notebook**. Il percorso può essere scritto o selezionato con **Sfoglia…** e viene
verificato prima di salvare. Sono disponibili cinque modalità:

- **Kernel Jupyter installato**: usa il kernel selezionato nella barra.
- **Server Jupyter (Docker / remoto)**: collega il kernel di un server HTTP, come descritto sopra.
- **Interprete Python (kernel persistente)**: usa esattamente l’eseguibile Python
  scelto, per esempio quello di un ambiente virtuale. Deve avere `ipykernel`
  installato. Conserva variabili, output ricchi e input tra le celle.
- **Interprete (celle indipendenti)**: esegue ogni cella come file sorgente con
  l’interprete indicato. Imposta estensione e linguaggio (per esempio `.js` e
  `javascript` con Node, oppure `.sh` e `shell` con Bash). Gli argomenti aggiuntivi
  sono un array JSON, per esempio `["--no-warnings"]`. L’ordine è eseguibile,
  argomenti, file sorgente. Per Python in questa modalità è utile `["-u"]`.
- **Compilatore C / C++ (celle indipendenti)**: ogni cella contiene un programma
  completo, incluso `main`. Usa un compilatore compatibile con `sorgente -o
  eseguibile`, come clang/gcc; per esempio `.c`, `c` e `["-std=c11"]`. Prima
  compila, poi avvia il programma se la compilazione riesce.

Le ultime due modalità hanno stdout/stderr, input tramite il campo `stdin` e
interruzione, ma non condividono variabili tra celle e non producono output MIME
Jupyter. Le sorgenti temporanee e gli eseguibili vengono rimossi al termine; la
directory di lavoro resta quella del notebook. Il compilatore deve essere già
installato insieme alle librerie richieste dal programma.

**Applica** arresta il kernel corrente. Le impostazioni sono conservate per
percorso del notebook nel progetto (`YAAM-data/editor/notebook-settings.json`); i percorsi
degli eseguibili non vengono inseriti nel `.ipynb`. Se rinomini il notebook,
configura il suo nuovo percorso dalla rotellina. Le impostazioni non eseguono
automaticamente alcuna cella.
`notebook-settings.json` è un file interno facoltativo riconosciuto dal validatore:
può rimanere nel progetto durante chiusura e riapertura, senza interventi manuali.

Sono visualizzati stdout/stderr, risultati delle espressioni, traceback, PNG,
JPEG, GIF, SVG, HTML, Markdown e JSON. Sono gestiti `clear_output(wait=True)` e
gli aggiornamenti di `display_id`. Gli HTML prodotti da un’esecuzione esplicita
possono contenere controlli e JavaScript inline in un iframe isolato. Gli output
HTML caricati dal disco non eseguono script. Gli iframe non accedono al bridge
nativo, alla rete o ai file locali. Le loro dimensioni verticali sono regolabili.
Gli output oltre 16 MB per esecuzione interrompono il kernel con un messaggio.

Il codice eseguito nel kernel ha i permessi del processo (locale o nel container), come il codice
eseguito nel terminale di Code. L’isolamento dell’iframe riguarda solo la
visualizzazione degli output, non il codice Python o degli altri linguaggi.

### Requisiti e limiti

`jupyter_client` e `ipykernel` sono inclusi in `engine/requirements.txt`; il bridge
usa il Python scelto normalmente da YAAM (`engine/.venv` quando presente). Per un
ambiente esistente si possono installare con:

```sh
engine/.venv/bin/python -m pip install 'jupyter_client>=8.6,<9' 'ipykernel>=6.29,<8'
```

Per condividere variabili con altri linguaggi serve un kernelspec installato
e il relativo runtime; in alternativa si possono usare le celle indipendenti.
Le librerie utilizzate dalle celle devono essere disponibili nell’ambiente del
kernel scelto. Per le modalità locali non sono necessari un server Jupyter HTTP o una porta pubblica.

Le estensioni frontend Jupyter, inclusi `ipywidgets` e i renderer MIME specialistici
non elencati sopra, non vengono caricate: i relativi dati vengono conservati e,
quando disponibile, viene mostrata la rappresentazione testuale. Le immagini
Markdown devono essere incorporate nella cella; quelle remote o riferite tramite
un percorso locale non vengono caricate automaticamente.

## Verifica

```sh
npm run test:notebooks
```

La suite Electron avvia l’applicazione reale in una finestra nascosta, con HOME,
profilo Electron e progetto temporanei distinti da qualunque istanza aperta.
Usa kernel Jupyter reali e ne verifica anche l’arresto. I test unitari coprono
formato, conservazione dei dati, inizializzazione dei file, accessi IPC, percorsi
esterni/symlink e annullamento dell’avvio durante la risoluzione di Python.

L’implementazione è in `src/shared/notebook.js`,
`src/renderer/js/code-notebook.js`, `src/main/notebook-kernels.js` ed
`engine/notebook_kernel.py`, con integrazioni in workspace, preload e main.
