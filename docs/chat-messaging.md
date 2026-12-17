# Messaggi fra chat

I tag chat vengono evidenziati nello stesso modo nei messaggi utente e LLM di tutti i provider, durante lo streaming e nella cronologia, incluse citazioni, attività, codice e testo dei link. Il rendering usa i colori dell’elenco chat e i metadati salvati nei messaggi: un riferimento storico resta colorato anche se la chat non compare più nell’elenco. I nomi tradotti e quelli salvati continuano a essere riconosciuti quando cambia la lingua. Gli aggiornamenti dell’elenco aggiornano anche i tag già visualizzati senza ricreare le preview. Questa decorazione non cambia testo, citazioni, permessi o destinatari dei messaggi.

`YAAM_send_chat_message_sys` è un MCP di sistema obbligatorio per tutti i provider. Usa lo stesso controllo host di `write_chat_message` e non espone cronologie.

Un messaggio può indirizzare una chat autorizzata con `@`, una chat creata dal mittente oppure il mittente di una richiesta ricevuta. La creatrice diretta può leggere i messaggi con `YAAM_manage_chat_sys.read_chat_messages`. Nella direzione inversa, la chat creata può leggere la creatrice solo se il proprio utente scrive `@nome:read` (Maiusc+Invio nel selettore) o un comando come `Leggi @snow`. Per altre chat resta disponibile anche la delega esplicita del permesso di lettura.

Parametri di `send_chat_message`:

- `target_id`, `content`: destinatario e testo, fino a 64 KiB UTF-8.
- `attachments`: elenco facoltativo di `{path, access}`, con percorso originale assoluto e accesso `read`, `write` o `delete`. Il valore predefinito è `read`.
- `chat_permissions`: elenco facoltativo di `{chat_id, access}`, con accesso `message` o `read`. I tag `@` nel testo delegano i permessi posseduti sulle chat indicate; i nomi senza `@` non concedono nulla. Una voce esplicita permette di limitare il livello delegato.
- `reply_to`: identificativo del messaggio ricevuto. Se omesso, l'host collega la risposta alla richiesta ancora aperta del destinatario, quando presente.

L'host verifica i permessi effettivi al momento dell'invio e firma destinatario, testo, allegati, deleghe e collegamento della risposta. Il trasporto rifiuta modifiche successive a questi campi. Contatti ricordati, testo ricevuto e copie del registro nella UI non costituiscono autorizzazione. I file delle cronologie e i dati privati del provider non possono essere allegati per aggirare il controllo sulle chat.

Ricevere una richiesta consente di rispondere al mittente. La coda rifiuta le deleghe che darebbero alla destinataria accesso alla propria creatrice. Ogni richiesta riceve una risposta: se il modello non invia una risposta collegata, il completamento del turno registra e inoltra il testo finale. Ragionamento, risultati dei tool e cronologia privata non vengono inoltrati. Anche annullamenti ed errori producono un esito. Una risposta non richiede a sua volta una risposta automatica. La coda assegna a ciascun messaggio esterno un turno dedicato, così ogni risposta finale raggiunge il proprio mittente.

Il completamento e la risposta automatica vengono salvati insieme nel registro host. Ripetizioni identiche sono deduplicate; variazioni di contenuto o permessi sulla stessa consegna sono rifiutate. Il recupero dopo un'interruzione non ripete una risposta già registrata. Entrambe le cronologie mostrano schede aperte con direzione, interlocutore, testo, allegati e livelli delegati. Una risposta riporta la direzione anche nella sua intestazione. Le deleghe ricevute possono essere revocate dalla lista accessi.

I test dedicati coprono il bridge autenticato, il registro persistente, le policy Python e il percorso MCP reale in un profilo Electron separato. `tests/chat-messaging.electron.cjs` verifica inoltre presentazione, code, contesti separati e assenza di cicli di risposta senza avviare CLI di modelli.
