# Gestione delle chat tramite MCP

`engine/manage_chat_mcp.py` espone `YAAM_manage_chat_sys`: un MCP Python di sistema, iniettato nelle conversazioni di OpenAI, Claude, Grok, Qwen e Antigravity anche senza selezioni nella base di conoscenza. La voce rimane selezionata e bloccata nel selettore MCP. Non è un MCP opzionale. Compattazione e suggerimenti di digitazione non sono turni di gestione; i subagenti non possono amministrare la cronologia globale.

Il server espone `create_chat`, `rename_chat`, `set_chat_settings`, `set_chat_pinned`, `delete_chat`, `create_chat_folder`, `rename_chat_folder`, `set_chat_folder_pinned`, `delete_chat_folder`, `move_chat_item`, `list_chats`, `read_chat_messages` e `write_chat_message`. Python autentica la conversazione, ricava le menzioni effettive dallo stato fidato e verifica le dichiarazioni dell’utente. Il processo Electron applica i controlli sugli elementi e usa gli stessi archivi e aggiornamenti dell’interfaccia. L’identità chiamante, il progetto e gli identificativi autorizzati provengono dall’host.

| Punto | Comportamento |
| --- | --- |
| A.0 | Il server Python è disponibile di default nelle chat di tutti i provider supportati. |
| A.1 | Creazione di chat vuota con titolo, provider connesso, modello, effort e avatar emoji opzionale. Il risultato contiene subito ID e identificativo. |
| A.2 | Solo la creatrice diretta acquisisce implicitamente lettura e invio di messaggi, modifica dei metadati e pin. Il registro conserva la proprietà tra turni e riavvii. |
| B–C | Chat non create dalla conversazione chiamante: modifiche dei metadati e pin/unpin richiedono una menzione `@` verificata. |
| D | Per cancellare qualsiasi chat servono il suo tag `@` e la richiesta di cancellazione del turno corrente in `user_quote`. La chat chiamante non può cancellarsi. |
| E | Creazione cartelle con nome e avatar emoji opzionale. |
| F | Nome/avatar delle proprie cartelle modificabili liberamente; per le altre occorre `user_quote` con il nome indicato dall’utente. |
| G | Per cancellare qualsiasi cartella serve una richiesta esplicita dell’utente. In caso di omonimia, l’utente può precisare l’ID nel turno immediatamente successivo alla richiesta. Le chat e le sottocartelle al suo interno risalgono di un livello. |
| H | Spostamenti liberi solo se elementi coinvolti, cartella di origine e destinazione appartengono alla conversazione. Negli altri casi servono `@` per le chat e `user_quote` per le cartelle. Sono controllati anche gli elementi contenuti nelle cartelle spostate. |
| I | Tutti gli strumenti appartengono al MCP Python di sistema obbligatorio sopra indicato. |
| L | La chat creata può rispondere a una richiesta della creatrice. Per leggerne la cronologia serve un tag di lettura dell’utente nella chat creata, per esempio `@nome:read` o `Leggi @nome`. |

`user_quote` riporta una frase intera effettivamente scritta dall’utente della conversazione. Testo dell’assistente, messaggi ricevuti da altre chat, vecchie citazioni e semplici affermazioni del modello non concedono permessi. Se due cartelle hanno lo stesso nome, l’utente deve chiarire quale intende indicando l’ID della cartella; l’ID scelto autonomamente dal modello non disambigua l’autorizzazione. Creare una sottocartella dentro una cartella altrui richiede la stessa autorizzazione della destinazione.

Il registro host `YAAM-data/chats/.chat-management.json` conserva la provenienza separatamente dai salvataggi dell’interfaccia. Gli elementi esistenti senza provenienza verificata richiedono autorizzazione; non sono attribuiti retroattivamente al modello. La proprietà è legata anche alla data di creazione, per non riutilizzare i permessi su una trascrizione sostituita. Il modello non può modificare questo registro tramite strumenti di accesso ai file.

`list_chats` restituisce metadati e `ownedByCaller`, mai le trascrizioni. `read_chat_messages` restituisce testo e ruolo con paginazione: `offset` e `nextOffset` scorrono i messaggi; `content_offset` e `nextContentOffset` permettono di leggere interamente messaggi lunghi senza dividere caratteri Unicode. Non vengono concessi diritti generici di modifica dei file JSON.

`write_chat_message` verifica l’accesso e usa la coda durevole esistente di YAAM. La chat appena creata è raggiungibile subito tramite ID, anche se assente dall’elenco dei contatti iniziale. La conferma significa messaggio accodato, non risposta del modello destinatario. È consentito un messaggio per destinatario per turno; un tentativo identico restituisce la stessa ricevuta. `YAAM_send_chat_message_sys.send_chat_message` rimane compatibile con le chat create dalla conversazione.

## Test isolati

Il vecchio `send_chat_message` passa attraverso la stessa autorizzazione Python di `write_chat_message`. Anche il trasporto Electron rifiuta messaggi verso la creatrice senza un’attestazione del permesso di invio o risposta prodotta dall’host Python, legata a destinatario e contenuto: un contatto ricavato dalla corrispondenza non basta. La regola riguarda le chat della cronologia create con `create_chat`; i subagenti nativi conservano il proprio protocollo separato.

- `node --test tests/chat-manage.test.js tests/chat-management-access.test.js tests/chat-message-bridge.test.js`
- `engine/.venv/bin/python -m unittest tests.test_manage_chat_mcp tests.test_chat_management_authorization tests.test_chat_message_mcp`
- `node scripts/electron-tests.js chat-manage-mcp kb-system-picker chat-history-actions`

Il test `chat-manage-mcp` avvia Electron con profilo e progetto temporanei, un engine Python e un server MCP Python separato comunicante su stdio; usa il dispatcher reale, gli archivi reali e la coda messaggi, senza processi LLM, account o conversazioni dell’utente. `kb-system-picker` verifica il blocco del selettore anche mediante clic, tastiera e cambio lingua; `chat-history-actions` verifica le azioni e la persistenza della cronologia nei temi chiaro e scuro.

La seconda sessione engine di `chat-manage-mcp` usa l’identità di una chat appena creata e verifica il punto L: nessun accesso inverso tramite messaggi ricevuti, accesso dopo il tag dell’utente e blocco dopo la revoca, sia nel MCP di gestione sia nello strumento di messaggistica precedente. Controlla anche il rifiuto delle richieste dirette al trasporto prive dell’attestazione dell’host. I test di autorizzazione distinguono queste chat dai subagenti e verificano che non ereditino i contatti della creatrice.
