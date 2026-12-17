# Identificativi delle chat

Ogni conversazione riceve un identificativo leggibile al salvataggio del primo messaggio dell'utente. La sola bozza non lo assegna. Il titolo resta modificabile e può essere uguale a quello di un'altra chat; l'identificativo rimane stabile e univoco nella cartella `chats` del progetto, comprese le conversazioni non aperte.

Nel JSON viene memorizzato, per esempio, `"identifier": { "word": "pineapple", "suffix": "1" }`. La parola inglese è la chiave stabile; il suffisso è una stringa decimale per non perdere precisione anche con numeri grandi. La cronologia mostra `ananas` in italiano e `pineapple` in inglese, in piccolo sotto il titolo e sopra la data di creazione. Il suffisso `1` non viene mostrato. Cambiare solo il titolo, il colore, la lingua o cancellare singoli messaggi conserva l'identificativo.

La scelta è casuale tra i 5.000 tag del catalogo ancora liberi. Non vengono più creati suffissi numerici: esauriti i tag, la creazione viene rifiutata con un messaggio localizzato che invita a cancellare alcune chat. Gli identificativi storici con suffisso rimangono validi e stabili. Una cancellazione riuscita libera l'identificativo. Le assegnazioni e modifiche simultanee, anche tra processi sullo stesso progetto, vengono serializzate, comprendendo sia la verifica sia il salvataggio del JSON. Le chat esistenti ricevono i campi mancanti al caricamento della cronologia; titolo, contenuti, bozze e date non cambiano. Nei conflitti derivati da file importati o nuove traduzioni, gli identificativi personalizzati hanno precedenza su quelli automatici. Tra copie dello stesso identificativo viene conservata la prima in ordine di nome del file e vengono riassegnate le altre.

## Modifica e colore

La matita nella cronologia apre una finestra con titolo, identificativo e selettore del colore. L'anteprima si aggiorna durante la modifica. **Salva** valida e aggiorna tutti i campi insieme; un errore o un identificativo già occupato lascia invariati tutti i dati. **Annulla** scarta le modifiche.

Gli identificativi personalizzati ammettono da 1 a 50 caratteri ASCII: lettere `A–Z`, `a–z` e numeri `0–9`, senza spazi, accenti o simboli. Le maiuscole vengono conservate, ma non distinguono due identificativi ai fini dell'unicità. Il controllo confronta anche le traduzioni degli identificativi automatici in tutte le wordlist caricate, ignorando accenti e maiuscole: `Delfino` non può convivere con un altro identificativo automatico `dolphin`/`delfino`. Anche le nuove assegnazioni automatiche evitano i nomi personalizzati già occupati.

Un valore personalizzato viene salvato come `"identifier": { "custom": "Studio42" }` e appare esattamente come inserito in ogni lingua. Se il campo dell'identificativo automatico non cambia, anche quando contiene accenti o trattini, conserva invece la traduzione tramite wordlist. Una bozza può ricevere un identificativo personale prima del primo invio solo su scelta esplicita dell'utente. Cambiare soltanto identificativo o colore non blocca l'aggiornamento del titolo automatico al primo prompt.

Il colore viene salvato nel campo `identifierColor`, per esempio `"#2f81bc"`, e rimane stabile dopo riavvio, cambio lingua e aggiornamento dei messaggi. Al primo identificativo automatico viene scelto casualmente da una palette di 16 colori con contrasto verificato sugli sfondi della cronologia nei temi chiaro e scuro, comprese le righe selezionate. Le chat esistenti senza colore ne ricevono uno una sola volta. Il selettore nativo permette di scegliere un altro colore, mostrato fedelmente nell'anteprima e nella cronologia. È possibile scegliere il colore anche per una bozza senza assegnarle un identificativo: verrà utilizzato al primo invio.

## Wordlist e nuove lingue

I file UTF-8 si trovano accanto alle traduzioni dell'interfaccia, nella cartella `.YAAM/lang` della home utente su Windows, Linux e macOS:

- `chat-words.en.txt`: 5.000 tag inglesi, uno per riga.
- `chat-words.it.txt`: le 5.000 traduzioni italiane nelle medesime posizioni.

Le copie distribuite con il programma sono in `src/i18n/`. Al primo avvio vengono installati i file mancanti. Le copie standard precedenti da 512 o 812 voci vengono aggiornate automaticamente e senza cambiare gli abbinamenti esistenti; un aggiornamento interrotto viene completato al riavvio. Liste personalizzate o con altre lingue rimangono inalterate e conservano la propria capacità. Il catalogo distribuito conserva le prime 812 coppie e aggiunge tag descrittivi tradotti (per esempio `bluedolphin` / `delfino-blu`) fino a 5.000 voci per lingua.

Per una lingua con identificativo `fr` e traduzioni dell'interfaccia in `fr.json`, aggiungere `chat-words.fr.txt` nella stessa cartella. La riga 1 deve tradurre la riga 1 inglese, la riga 2 deve tradurre la riga 2, fino all'ultima. Riavviare YAAM per caricare il nuovo file: non servono modifiche al codice. Se la lingua dell'interfaccia non ha ancora una wordlist, gli identificativi appaiono in inglese.

Le parole devono essere minuscole, senza righe vuote, numeri o duplicati, anche ignorando maiuscole e accenti. L'inglese usa solo lettere `a-z`; le traduzioni ammettono lettere accentate, trattini e apostrofi nei composti. Sono accettati file con o senza newline finale, BOM UTF-8 e terminazioni di riga Windows. Tutte le liste devono avere lo stesso numero di righe. Una lista non valida viene segnalata all'avvio indicando il file e il problema, per evitare corrispondenze errate o identificativi visualizzati uguali.

Per ampliare il vocabolario, aggiungere nuove righe corrispondenti in tutte le lingue. Conservare le parole inglesi già usate: cambiare una chiave esistente non modifica gli identificativi salvati, che continueranno a mostrarla come ripiego inglese se non è più presente nella lista. Cambiare la sola lingua di visualizzazione non riscrive i JSON delle chat.
