# Assistenza alla scrittura

In **Impostazioni → Assistenza alla scrittura**, attiva i suggerimenti,
scegli un provider connesso, un modello e il livello di effort e premi
**Applica**. La scelta vale per tutti i progetti, anche se la chat usa un
altro modello per rispondere. Conviene un modello veloce ed economico,
perché una bozza può generare più richieste.

Il timeout di inattività accetta minuti positivi, anche frazionari.
Il valore iniziale è 120. Un timeout inferiore alla pausa di quattro
secondi fa scadere la sessione prima della richiesta.

## Mentre scrivi

Quando apri una chat, YAAM avvia una CLI dedicata in background. Il modello
riceve la prima richiesta dopo quattro secondi senza digitazione. Può
completare una parola o una frase nel punto di inserimento e proporre
correzioni anche nel resto del messaggio. Può anche lasciare il testo com'è.

Le aggiunte appaiono in grigio chiaro. Le lettere da togliere appaiono
in grigio chiaro e barrate. Ogni pressione di **Tab** applica una sola
proposta da sinistra a destra. Il cursore torna al punto di scrittura,
tenendo conto dei cambiamenti di lunghezza che lo precedono. **Esc** scarta
le proposte. Fino all'accettazione il testo originale resta intatto.

## Contesto e durata

Il provider scelto per l'assistenza riceve la bozza, la posizione del
cursore, i messaggi e le risposte visibili, le selezioni, i riferimenti ad
allegati e tag, le attività e lo stato dei subagenti. Se scegli un provider
diverso da quello della chat, considera che anche quel provider riceverà
questo contesto. La CLI di scrittura ha gli strumenti disabilitati e non
può aprire autonomamente gli allegati. Le predizioni restano fuori dalla
cronologia delle risposte.

La CLI attende il primo testo senza inviare una richiesta di preparazione
al modello. Quando il contesto è invariato, le richieste successive
trasmettono solo la nuova bozza e i dati per posizionare e identificare il
suggerimento. Se cambia la conversazione, YAAM ricrea la sessione con il
contesto aggiornato. Un rinnovo periodico limita l'accumulo delle vecchie
previsioni a 24 richieste o 64.000 unità UTF-16 di bozze.

L'inattività decorre dall'apertura e riparte a ogni modifica del testo.
Una risposta del modello non prolunga il timeout. Alla scadenza YAAM
termina i processi della singola chat. La digitazione successiva riavvia
l'assistenza. La chiusura del pannello e la disattivazione la arrestano.

## Prove riproducibili

Dalla radice del progetto, queste prove usano fornitori simulati e profili
temporanei. Occorrono le dipendenze di YAAM e l'ambiente Python del motore.

```sh
node --test tests/chat-typing-hints.test.js tests/chat-context-rendering.test.js tests/typing-hints-*.test.js
engine/.venv/bin/python -m unittest tests.test_typing_hints
node_modules/.bin/electron tests/settings-typing-hints.electron.cjs
node_modules/.bin/electron tests/chat-typing-hints.electron.cjs
```

Le prove seguenti usano le **CLI reali** già connesse e possono consumare
credito o quota. Ogni esecuzione apre una finestra Electron nascosta con un
profilo e un progetto separati. Prepara la conversazione sintetica, digita
il prefisso carattere per carattere e accetta le proposte con Tab. I testi
obiettivo restano nel processo di misura. I casi che ripetono per intero
una frase della cronologia sono contrassegnati con `historyRecall`.

```sh
results="$(mktemp -d)"
for provider in claude openai antigravity
do
  for suite in report booking editing handoff
  do
    node_modules/.bin/electron scripts/probe_typing_hints.electron.cjs "$provider" "$results/$provider-$suite.json" "$suite"
  done
done
printf '%s\n' "$results"
```

`antigravity` è il connettore YAAM per Google Gemini. Dopo il nome della
serie si possono indicare modello ed effort. La serie `editing` usa mezzo
minuto di inattività e verifica l'uscita dei processi prima di chiudere il
progetto. Il rapporto distingue la pausa di digitazione (`pauseMs`) dal
tempo fino alla comparsa della proposta (`visibleMs`). Per ogni Tab misura
la distanza di Levenshtein dal testo previsto. Il codice di uscita 2
segnala una bozza che non si è avvicinata all'obiettivo, un Tab che non ha
ridotto la distanza o una modifica proposta su un controllo già corretto.
Il codice 1 indica un errore di esecuzione o di verifica.
