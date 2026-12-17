# Citazioni collegate: protocollo backend e UI

`src/renderer/js/chat-quotes.js` è UMD: `window.YAAMChatQuotes` nel renderer e `require(...)` nel backend. Va caricato prima di `chat-context.js`.

API: `normalize(ref)`, `create(message, chatId, selectedText, {occurrence: 0})`, `select(ref, resolvedText, selectedText, {occurrence: 0})`, `resolve(ref, messagesOrChat)` e `isReference(value)`. `create` restituisce `null` se la selezione non è rappresentabile in modo sicuro; assegna un ID alla fonte solo dopo un match valido, se manca. Se la UI ha già assegnato l'ID, viene conservato. `select` controlla il digest del testo transitorio e interseca le parti originali, conservando la fonte e l'occorrenza anche nelle citazioni cross chat; non richiede un lookup della chat originaria e non salva testo. La UI può togliere virgolette sintetiche soltanto quando la selezione coincide esattamente con `"` + testo risolto + `"`. `resolve` restituisce testo o `null`; con un oggetto chat verifica anche il suo ID. Un array di messaggi deve appartenere alla fonte già scelta dal chiamante.

Descriptor immutato:

```json
{"version":1,"chatId":"chat-one","messageId":"message-one","field":"content","parts":[{"start":0,"end":5}],"digest":"sha256:..."}
```

Gli indici sono unità UTF-16; il digest è SHA-256 sui byte UTF-16LE dell'estratto. Le parti contengono solo intervalli ordinati non sovrapposti oppure `separator` contenente esclusivamente whitespace. Non esiste un campo snapshot del testo selezionato. Spazi iniziali, indentazione e spazi finali vengono preservati. Le slice esatte, anche lunghe e contenenti underscore, vengono restituite come un unico intervallo prima della costruzione delle parti. Il matching Markdown conserva la posizione delle lettere nella fonte; non inventa caratteri non-whitespace. `occurrence` usa l'ordine visibile anche quando una ripetizione è formattata e un'altra è testo semplice.

Limiti: fonte 16 Mi unità UTF-16, estratto 1 Mi, massimo 1024 parti e 16384 unità nel JSON normalizzato. Markup non supportato, trasformazioni di caratteri quali entità HTML e selezioni oltre i limiti possono risultare non citabili.

La UI usa `composeQuote(text, sourceElement, options)` per selezioni reali e `composeQuote(string)` per citazioni manuali legacy. I nuovi messaggi hanno `content` e `promptText` uguali al solo testo della richiesta, anche vuoto; `quotes` contiene i descriptor. Bozze, queue, editing e scheduled entries supportano ref e stringhe legacy. Gli eventuali blockquote legacy restano compatibili.

`buildPrompt` e `buildFollowupPrompt` includono `quotes` senza risolverle, mantengono i turni con sole citazioni e spiegano l'uso di `YAAM_conversation_isolation_sys.read_quote`. `compaction.references.quotes` conserva i descriptor storici. `nativeQuotedInput(entry)` può inoltrare `buildFollowupPrompt` come `content` a `controlSubagent` quando ci sono ref: il testo citato non viene copiato. La continuation va persistita prima dell'invio.

`read_quote(ref, offset=0, limit=8000)` restituisce `{ref,text,offset,totalChars,nextOffset}`. Offset e dimensioni sono UTF-16; le pagine non dividono coppie surrogate. Il tool controlla il descriptor esatto negli slot `quotes` dei messaggi utente della chat corrente, nella queue pendente o nei riferimenti di compaction. Per follow-up ancora non salvati accetta soltanto i ref del `Current user message (JSON)` ricevuto dall'host, revocati da una cancellazione successiva. Non ricava autorizzazioni dal testo del modello, dalla cronologia arbitraria o da altri campi del prompt.

Un broadcast può registrare una citazione di un'altra chat: solo quell'estratto viene esposto; non si aggiungono grant per il transcript, altre citazioni o file della fonte. Il routing MCP native usa la chat della continuation del chiamante autenticato; un altro child non può leggere un descriptor registrato solo nel primo. Fonte assente, ID duplicato, checksum diverso, namespace reindirizzato tramite symlink e vecchia copia legacy dietro una fonte canonica rimossa causano errore. Nessun recupero da transcript native o copie del testo.

Lo storage conserva le citazioni nel formato salvato. Preserva l'ID persistito anche se un vecchio snapshot lo omette. Una cancellazione esplicita (`contextInvalidated`) sostituisce il JSON, registra tombstone per ID/hash con conteggi dei superstiti, invalida sessione e checkpoint che includevano il testo rimosso e aggiorna il marker native. `messageDeletionVersion` è metadata interno: i follow-up verso una sessione avviata prima della cancellazione vengono rifiutati, mentre un processo nuovo riceve la generazione corrente.

Due nuovi messaggi privi di ID e perfettamente identici a vecchi snapshot non sono distinguibili dal solo contenuto. I conteggi proteggono i superstiti e impediscono la reintroduzione delle copie cancellate; per aggiungere intenzionalmente una nuova copia identica dopo una cancellazione, assegnare un nuovo `message.id` prima del persist. Gli snapshot legacy senza ID né segnale di invalidazione non provano una cancellazione esplicita.

La preview UI di una citazione cross chat passa dall'IPC `chat:quote-preview`: restituisce solo l'estratto verificato e ancora presente sul disco. La cache del renderer è transitoria e viene invalidata alla cancellazione della fonte anche per pannelli parcheggiati. Questo endpoint UI è separato dal controllo dei descriptor autorizzati nel MCP dell'LLM.

Correzione del 6 ottobre 2026: durante una risposta con strumenti, selezionare due blocchi visibili separati da attività nascoste produceva «Impossibile citare il testo». Il matcher cercava la selezione nel transcript completo, inclusi i dettagli non selezionati. Inoltre, le occorrenze ripetute potevano essere associate al blocco sbagliato; la sostituzione del DOM alla fine del turno poteva annullare il clic su un menu ancora aperto.

Il parser canonico espone ora, su richiesta (`sourceRanges: true`), gli intervalli UTF-16 dei blocchi originali. La selezione conserva le chiavi dei soli blocchi visibili coinvolti e conta le occorrenze dentro il primo blocco selezionato. `createInRanges` traduce la selezione in intervalli del campo `content`, saltando strumenti/ragionamenti non selezionati e verificando il digest. I riferimenti restano nello stesso formato, senza copie del testo, e sopravvivono all'aggiunta di output e della risposta finale. Le terminazioni CRLF/CR mantengono gli offset originali; contenuti legacy trasformati dal parser non ricevono offset inventati. Il menu ritrova il messaggio tramite la sua identità in memoria se il DOM è stato ricreato, ma non recupera messaggi eliminati.

Regressioni aggiunte: citazioni durante una funzione in corso, selezioni tra blocchi separati da strumenti nascosti, frasi ripetute, completamento del turno con menu aperto, codice in strumenti incompleti, invio e rilettura dal JSON con riferimenti compatti, offset Unicode e CRLF. Per eseguire i test UI mirati includendo l'inizializzazione dei menu usare `YAAM_CHAT_UI_TEST_FILTER='[Qq]uot|selected user|message menus expose|deleting one duplicate|failed deletion rolls back|deleting either active turn'` con `electron tests/chat-ui.electron.cjs`, impostando le directory temporanee isolate. Un filtro più ampio che selezioni test dipendenti senza la loro inizializzazione produce errori di fixture, non risultati validi per quei casi.

Verifica della correzione: 159 test Node (17 su citazioni/preview/prestazioni e 142 su rendering/contesto/composer/storage/broadcast), 47 test Python e 21 controlli Electron (20 casi funzionali più controllo degli errori applicativi), tutti superati. Le prove usano dati sintetici e istanze separate; non richiedono chiamate a provider reali né il riavvio dell'istanza di lavoro.

Verifiche finali eseguite in directory temporanee e processi separati:

- 135 test Node su citazioni, composer, storage/worker/cache/scan, contesto, compaction, broadcast e IPC preview: exit code 0.
- 135 test Python su citazioni, MCP stdio/live e relativo catalogo, routing child, scope, sessioni e checkpoint native: exit code 0. L'asserzione del catalogo preesistente è stata aggiornata per includere `read_quote`.
- 18 test mirati Electron su selezione utente/LLM e Markdown, anteprima e messaggio inviato, quote-only, bozze/queue, citazioni lunghe salvate su JSON reale, citazioni cross chat, menu e cancellazione con rollback: exit code 0. Il test lungo verifica che il testo originale compaia una sola volta sul disco e nel contesto ricostruito e scompaia dopo la cancellazione della fonte.
- Audit i18n: nessun errore.

La precedente esecuzione completa della suite UI ha segnalato anche errori nei test dei cataloghi provider, permessi e concorrenza; la suite completa non è quindi certificata verde. Le verifiche mirate sopra sono state rieseguite dopo le correzioni finali e non hanno errori. L'istanza YAAM che ospita la conversazione non è stata interrotta.
