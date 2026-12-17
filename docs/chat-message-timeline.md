# Attribuzione e ordine dei messaggi

Ogni nuova risposta salva `model` ed `effort` sul proprio messaggio assistant
nel JSON della chat. Il renderer li mostra al passaggio del mouse accanto
alla data; il provider continua a essere indicato dall’avatar. I cambi nel
composer non modificano l’attribuzione delle risposte già prodotte. Per i
messaggi precedenti si usa il modello eventualmente presente nel contesto
salvato, accompagnato da «Sforzo: Non registrato» se l’effort non era stato
memorizzato. Non si deduce l’effort dalle impostazioni attuali né si modifica
il JSON storico. Un effort esplicitamente vuoto (modello senza selezione
dell’effort) resta omesso.

Il testo di una risposta e il turno inviato al provider restano integri.
`message.timeline` conserva la posizione degli invii forzati, della corrispondenza
con altre chat, dei terminali, delle compattazioni native e degli errori. Se durante una risposta
arrivano una richiesta o una replica, il riquadro segue il testo già scritto.
Il blocco di codice o strumento eventualmente aperto resta intero. Il testo
successivo compare sotto il riquadro. Gli invii forzati conservano il punto
di separazione alla successiva apertura o chiusura di un blocco del provider.

Ogni [terminale condiviso](chat-terminals.md) compare una sola volta nella chat.
La posizione salvata durante la risposta richiama la scheda tramite ID.
Per i terminali aperti tra i messaggi si usa l’orario di creazione. Il flusso
del terminale rimane nel registro dedicato della conversazione.

Alla riapertura, il renderer usa le posizioni salvate. Per le chat precedenti
confronta gli orari dei messaggi e dei trasferimenti. Quando manca un orario,
usa il turno associato e i legami tra richieste e risposte.

I punti validi provengono dal parser canonico `engine/transcript.py`, con
`timeline: true`: marcatori in esempi, codice e testo escapato non interrompono
una risposta. Una notifica di compattazione nativa costituisce già una pausa.
Il completamento aggiorna lo stesso box senza spostarlo. Per la compattazione
YAAM, `YAAMCompactions[].position` conserva l’offset e l’istante iniziale,
senza modificare i messaggi che vengono riassunti.

Le viste dei segmenti mantengono il riferimento al messaggio originale per
citazioni, eliminazione e contesto. Gli indici dei blocchi restano globali;
posizioni di lettura ed esecuzioni esplicite di codice distinguono i segmenti.
Il JSON conserva i punti di separazione anche dopo chiusura e riapertura.

Verifiche mirate:

```sh
npm run build:css
node --test tests/chat-timeline.test.js tests/chat-timestamps.test.js tests/chat-storage.test.js
node_modules/.bin/electron tests/chat-timeline.electron.cjs
node_modules/.bin/electron tests/chat-followup.electron.cjs
node_modules/.bin/electron tests/chat-compaction.electron.cjs
node_modules/.bin/electron tests/chat-session-settings.electron.cjs
```

Il nuovo test Electron usa renderer e salvataggio JSON reali in un progetto,
profilo e sessione temporanei, con trasporto dei provider simulato e rete
disabilitata. Non riavvia né controlla l’istanza YAAM che ospita il lavoro.
