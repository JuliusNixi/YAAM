const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {loadLanguages}=require('../src/shared/i18n');
test('historical message editing labels load in English and Italian', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-edit-labels-'));
  try {
    const result = await loadLanguages(directory);
    assert.equal(result.ok, true);
    const expected = {
      Modify: 'Modifica',
      'Editing message · sending replaces this message and all later messages.': 'Modifica in corso · l’invio sostituisce questo messaggio e tutta la conversazione successiva.',
      'Replace and send': 'Sostituisci e invia',
      'Could not modify the message.': 'Impossibile modificare il messaggio.',
      'The conversation has changed.': 'La conversazione è cambiata.',
    };
    for (const [label, italian] of Object.entries(expected)) {
      assert.equal(result.languages.find(language => language.id === 'en').translations[label], label);
      assert.equal(result.languages.find(language => language.id === 'it').translations[label], italian);
    }
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
test('the waiting phrases of a running answer reach installed catalogs without replacing custom translations', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-thinking-phrases-'));
  try {
    const dir = path.join(home, '.YAAM', 'lang'); await fs.mkdir(dir, { recursive: true });
    // An Italian catalog installed before the phrases existed, with a custom label.
    const { chat_thinking: added, ...earlier } = structuredClone(require('../src/i18n/default-translations.json').it);
    earlier.chat_timeline['Thinking...'] = 'Ci penso...';
    await fs.writeFile(path.join(dir, 'it.json'), JSON.stringify({ lang_name: 'Italiano', translations: earlier }));
    const result = await loadLanguages(home);
    assert.equal(result.ok, true);
    const italian = {
      'Warming up the neurons…': 'Scaldo i neuroni…', 'Racking my brain…': 'Mi spremo le meningi…',
      'Connecting the dots…': 'Unisco i puntini…', 'Thinking really, really hard…': 'Penso forte, fortissimo…',
      'Tuning the synapses…': 'Accordo le sinapsi…', 'Weighing the pros and cons…': 'Soppeso pro e contro…',
      'Overthinking, as usual…': 'Rimugino, come al solito…', 'Channeling my inner philosopher…': 'Interrogo la mia vena filosofica…',
      'Letting the answer simmer…': 'Lascio sobbollire la risposta…', 'Turning coffee into answers…': 'Trasformo caffè in risposte…',
      'Adding a pinch of genius…': 'Aggiungo un pizzico di genio…', 'Dusting off the encyclopedia…': 'Spolvero l’enciclopedia…',
      'Assembling it without the manual…': 'Monto i pezzi senza istruzioni…', 'Polishing the answer…': 'Lucido la risposta…',
      'Screwing in the idea light bulb…': 'Avvito la lampadina delle idee…', 'Consulting the rubber duck…': 'Consulto la paperella di gomma…',
      'Counting tokens on my fingers…': 'Conto i token sulle dita…', 'Asking the silicon nicely…': 'Chiedo gentilmente al silicio…',
      'Waking up the server hamsters…': 'Sveglio i criceti del server…', 'Counting to ten before replying…': 'Conto fino a dieci, poi rispondo…',
      'Herding stray ideas…': 'Rincorro le idee scappate…', 'Doing the math (twice)…': 'Rifaccio i conti, per sicurezza…',
      'Almost there… probably…': 'Quasi fatto… forse…', 'Consulting the stars and the docs…': 'Consulto le stelle e i manuali…',
      'Doing some mental gymnastics…': 'Faccio ginnastica mentale…',
    };
    assert.deepEqual(added, italian);
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'it.json'), 'utf8')).translations;
    assert.deepEqual(saved.chat_thinking, italian);
    assert.equal(saved.chat_timeline['Thinking...'], 'Ci penso...');
    const tables = Object.fromEntries(result.languages.map(language => [language.id, language.translations]));
    for (const [key, value] of Object.entries(italian)) {
      assert.equal(tables.it[key], value);
      assert.equal(tables.en[key], key);
    }
    assert.equal(tables.it['Thinking...'], 'Ci penso...');
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
test('the units of the elapsed time of a running answer reach installed catalogs without replacing custom translations', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'YAAM-elapsed-units-'));
  try {
    const dir = path.join(home, '.YAAM', 'lang'); await fs.mkdir(dir, { recursive: true });
    const defaults = require('../src/i18n/default-translations.json');
    const units = { '{seconds}s': '{seconds}s', '{minutes}m {seconds}s': '{minutes}m {seconds}s',
      '{hours}h {minutes}m {seconds}s': '{hours}h {minutes}m {seconds}s',
      '{days}d {hours}h {minutes}m {seconds}s': '{days}g {hours}h {minutes}m {seconds}s' };
    // An Italian catalog installed before the units existed, with a custom label.
    const earlier = structuredClone(defaults.it);
    for (const key of Object.keys(units)) delete earlier.chat_timeline[key];
    earlier.chat_timeline['Thinking...'] = 'Ci penso...';
    await fs.writeFile(path.join(dir, 'it.json'), JSON.stringify({ lang_name: 'Italiano', translations: earlier }));
    const result = await loadLanguages(home);
    assert.equal(result.ok, true);
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'it.json'), 'utf8')).translations;
    assert.deepEqual(Object.keys(saved.chat_timeline), Object.keys(defaults.it.chat_timeline));
    for (const [key, value] of Object.entries(units)) assert.equal(saved.chat_timeline[key], value);
    assert.equal(saved.chat_timeline['Thinking...'], 'Ci penso...');
    const tables = Object.fromEntries(result.languages.map(language => [language.id, language.translations]));
    for (const [key, value] of Object.entries(units)) {
      assert.equal(tables.it[key], value);
      assert.equal(tables.en[key], key);
    }
    assert.equal(tables.it['Thinking...'], 'Ci penso...');
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
test('new Italian queue labels are supplied without replacing custom translations',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'YAAM-i18n-test-'));
  try {
    const dir=path.join(home,'.YAAM','lang');await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'it.json'),JSON.stringify({lang_name:'Italiano',translations:{Send:'Manda',Stop:'Ferma'}}));
    const result=await loadLanguages(home);
    assert.equal(result.ok,true);
    const table=result.languages.find(language=>language.id==='it').translations;
    assert.equal(table.Send,'Manda');assert.equal(table.Stop,'Ferma');
    assert.equal(table['Select chats'],'Seleziona chat');
    assert.equal(table['Done selecting chats'],'Fine selezione');
    assert.equal(table['Send to {count} chats'],'Invia a {count} chat');
    assert.equal(table['{count} chats'],'{count} chat');
    assert.equal(table['Could not send to some chats.'],'Impossibile inviare ad alcune chat.');
    assert.equal(table['Schedule send'],'Programma invio');
    assert.equal(table['Date and time'],'Data e ora');
    assert.equal(table['Scheduled messages'],'Messaggi sospesi');
    assert.equal(table['Editing scheduled message'],'Modifica messaggio sospeso');
    assert.equal(table['Choose a send time.'],'Scegli data e ora di invio.');
    assert.equal(table['The send time must be in the future.'],'L’ora di invio deve essere nel futuro.');
    assert.equal(table['Queued messages'],'Messaggi in coda');
    assert.equal(table['Send now'],'Invia subito');
    assert.equal(table['Sending…'],'Invio in corso…');
    assert.equal(table['Waiting to send…'],'In attesa di invio…');
    assert.equal(table['Resume queue'],'Riprendi coda');
    assert.equal(table['Pause queue'],'Metti in pausa la coda');
    assert.equal(table['Google Antigravity reported a temporary failure. YAAM retried {count} times without success.'],'Google Antigravity ha segnalato un errore temporaneo. YAAM ha ritentato {count} volte senza successo.');
    assert.equal(table['Explain the part of the document I traced in red on the attached picture (page {page} of {pages} of “{name}”).'],"Spiegami la parte del documento che ho tracciato in rosso nell'immagine allegata (pagina {page} di {pages} di «{name}»).");
    assert.equal(table['Queue paused'],'Coda in pausa');
    assert.equal(table['Thinking...'],'Sto pensando...');
    assert.equal(table['Search this chat'],'Cerca in questa chat');
    assert.equal(table['Model settings'],'Impostazioni del modello');
    assert.equal(table['Open general settings data folder'],'Apri cartella dati impostazioni generali');
    assert.equal(table.Open,'Apri');
    assert.equal(table['Could not open the folder.'],'Impossibile aprire la cartella.');
    assert.equal(table['Cmd/Ctrl + click to open'],'Cmd/Ctrl + clic per aprire');
    assert.equal(table['Previous match'],'Risultato precedente');
    assert.equal(table['Next match'],'Risultato successivo');
    assert.equal(table['Close search'],'Chiudi ricerca');
    assert.equal(table['No results'],'Nessun risultato');
    assert.equal(table['Match {current} of {total}'],'Risultato {current} di {total}');
    assert.equal(table["Permissions"],"Permessi");
    assert.equal(table["Ask for approval"],"Chiedi approvazione");
    assert.equal(table["Requests awaiting your response"],"Richieste in attesa della tua risposta");
    assert.equal(table["Approval required"],"Approvazione richiesta");
    assert.equal(table["Your input is needed"],"È necessaria una tua risposta");
    assert.equal(table["Allow"],"Consenti");
    assert.equal(table["Deny"],"Nega");
    assert.equal(table["Send answers"],"Invia risposte");
    assert.equal(table["Write your answer…"],"Scrivi la tua risposta…");
    assert.equal(table["Waiting for approval…"],"In attesa di approvazione…");
    assert.equal(table["Waiting for your response…"],"In attesa della tua risposta…");
    assert.equal(table["Could not send the response."],"Impossibile inviare la risposta.");
    assert.equal(table["This request is no longer pending."],"Questa richiesta non è più in attesa.");
    assert.equal(table["Enter an answer for each question."],"Inserisci una risposta per ogni domanda.");
    assert.equal(table["Unknown permission mode."],"Modalità dei permessi non riconosciuta.");

    assert.equal(table['Reasoning and tools'],'Ragionamento e strumenti');
    assert.equal(table['YAAM authentication'],'Autenticazione YAAM');
    assert.equal(table['YAAM asked the model to repeat this call with a one-time authentication code. This first attempt was not executed.'],'YAAM ha chiesto al modello di ripetere questa chiamata con un codice di autenticazione monouso. Questo primo tentativo non è stato eseguito.');
    assert.equal(table['Call not executed: {tools}. The model did not repeat it with the authentication YAAM requires.'],'Chiamata non eseguita: {tools}. Il modello non l’ha ripetuta con l’autenticazione richiesta da YAAM.');
    assert.equal(table['Calls not executed: {tools}. The model did not repeat them with the authentication YAAM requires.'],'Chiamate non eseguite: {tools}. Il modello non le ha ripetute con l’autenticazione richiesta da YAAM.');
    assert.equal(table['Your messages'],'I tuoi messaggi');
    assert.equal(table['Collapse your messages'],'Comprimi i tuoi messaggi');
    assert.equal(table['Expand your messages'],'Espandi i tuoi messaggi');
    assert.equal(table['Could not save reading position.'],'Impossibile salvare la posizione di lettura.');
    assert.equal(table['Go to message {number}'],'Vai al messaggio {number}');
    assert.equal(table['Close panel'],'Chiudi pannello');
    assert.equal(table['Open chat here'],'Apri la chat qui');
    assert.equal(table['Show open chat'],'Mostra la chat aperta');
    assert.equal(table['Summarize YAAM history'],'Riassumi cronologia YAAM');
    assert.equal(table['Provider context · read-only'],'Contesto del provider · sola lettura');
    assert.equal(table['Compact provider context'],'Compatta il contesto del provider');
    assert.equal(table['Usage: unavailable'],'Uso: non disponibile');
    assert.equal(table['Failure reason'], 'Motivo del fallimento');
    assert.equal(table['The provider did not supply a failure reason and no diagnostic output was captured.'], 'Il provider non ha fornito il motivo del fallimento e non è stato acquisito alcun output diagnostico.');
    assert.equal(table['YAAM summary queued'],'Riassunto YAAM in coda');
    assert.equal(table['Manual YAAM summary'],'Riassunto YAAM manuale');
    assert.equal(table['YAAM history summarized'],'Cronologia YAAM riassunta');
    assert.equal(table['Native provider compaction cannot use tools.'],'La compattazione nativa del provider non può utilizzare strumenti.');
    assert.equal(table['{count} tokens freed'],'{count} token liberati');
    assert.equal(table['Unknown provider: {name}.'],'Provider sconosciuto: {name}.');
    assert.equal(table.Git,'Git');
    assert.equal(table['(CLI)'],'(CLI)');
    assert.equal(table["Send a message to a tagged, directly created or delegated history chat, or reply to a received request. Use native tools for parent/subagent communication; no @ tag is required."], "Invia un messaggio a una chat taggata, creata direttamente o autorizzata per delega, oppure rispondi a una richiesta ricevuta. Per la comunicazione tra genitore e subagenti usa gli strumenti nativi; non serve un tag @.");
    assert.equal(table["Automatically gives every model this chat’s file rules and paths: by default only this chat’s folder; attachments, typed paths, + selections and explicit chat read grants add access. YAAM checks tool paths and host reads in addition to the selected provider permissions."], "Fornisce automaticamente a ogni modello le regole sui file e i percorsi di questa chat: di default solo la cartella della chat; allegati, percorsi digitati, selezioni con + e autorizzazioni esplicite alla lettura delle chat ampliano gli accessi. YAAM controlla i percorsi degli strumenti e le letture dell’host, oltre ai permessi selezionati per il provider.");
    assert.equal(table['Context compaction timed out.'],'Tempo massimo per la compattazione del contesto superato.');
    assert.equal(table['Context compaction cannot use tools.'],'La compattazione del contesto non può utilizzare strumenti.');
    assert.equal(table['The model returned an empty context summary.'],'Il modello ha restituito una sintesi del contesto vuota.');
    assert.equal(table['The context summary is too long. Please try again.'],'La sintesi del contesto è troppo lunga. Riprova.');
    assert.equal(table['Copy LaTeX'],'Copia LaTeX');
    assert.equal(table['Save image'],'Salva immagine');
    assert.equal(table['Copy image'],'Copia immagine');
    assert.equal(table['Show in explorer'],'Mostra in Esplora file');
    assert.equal(table['Could not show the image.'],'Impossibile mostrare l’immagine.');
    assert.equal(table['Usage: unavailable'],'Uso: non disponibile');
    assert.equal(table['Mention attachment'],'Tagga allegato');
    assert.equal(table.Attachments,'Allegati');
    assert.equal(table['No matching attachments'],'Nessun allegato corrispondente');
    assert.equal(table['Chats and attachments'],'Chat e allegati');
    assert.equal(table['No matching chats or attachments'],'Nessuna chat o allegato corrispondente');
    assert.equal(table.Commands,'Comandi');
    assert.equal(table['No matching commands'],'Nessun comando corrispondente');
    assert.equal(table['Could not load commands.'],'Impossibile caricare i comandi.');
    assert.equal(table['Loading commands timed out.'],'Il caricamento dei comandi ha superato il tempo massimo.');
    assert.equal(table.Microphone,'Microfono');
    assert.equal(table['SKILLS cannot be used as a folder name.'],'SKILLS non può essere usato come nome di cartella.');
    assert.equal(table.Show,'Mostra');
    assert.equal(table['Find SKILL.md files'],'Cerca file SKILL.md');
    assert.equal(table['Choose a microphone'],'Scegli un microfono');
    assert.equal(table['Microphone level'],'Livello del microfono');
    assert.equal(table['No microphones found.'],'Nessun microfono trovato.');
    assert.equal(table['Could not access the microphone.'],'Impossibile accedere al microfono.');
    assert.equal(table['Could not transcribe the audio.'],'Impossibile trascrivere l’audio.');
    assert.equal(table['Chat ID:'],'ID chat:');
    assert.equal(table['Drop here your attachments'],'Rilascia qui gli allegati');
    assert.equal(table['Could not attach the dropped files.'],'Impossibile allegare i file rilasciati.');
    assert.equal(table['Message or / to passthrough commands or drag and drop attachments here or @ to tag'],'Messaggio o / per i comandi passthrough oppure trascina qui gli allegati o @ per taggare');
    assert.equal(table['Stop recording'],'Interrompi registrazione');
    assert.equal(table['Message sent to {identifier}'],'Messaggio inviato a {identifier}');
    assert.equal(table['Message received from {identifier}'],'Messaggio ricevuto da {identifier}');
    assert.equal(table['Could not send the chat message.'],'Impossibile inviare il messaggio alla chat.');
    assert.equal(table['Save file'],'Salva file');
    assert.equal(table.Preview,'Anteprima');
    assert.equal(table['Document preview'],'Anteprima documento');
    assert.equal(table['Page {{page}} of {{pages}}'],'Pagina {{page}} di {{pages}}');
    assert.equal(table['Could not preview the file.'],'Impossibile visualizzare l’anteprima del file.');
    assert.equal(table['Could not save the file.'],'Impossibile salvare il file.');
    assert.equal(table['Use suggestion'],'Usa suggerimento');
    assert.equal(table['Copy prompt'],'Copia prompt');
    assert.equal(table.Quote,'Cita');
    assert.equal(table['Quoted text'],'Testo citato');
    assert.equal(table['Remove quote'],'Rimuovi citazione');
    assert.equal(table['Could not quote the text.'],'Impossibile citare il testo.');
    assert.equal(table['Rename chat'],'Rinomina chat');
    assert.equal(table['Chat title'],'Titolo della chat');
    assert.equal(table['Enter a chat title.'],'Inserisci un titolo per la chat.');
    assert.equal(table['Could not rename the chat.'],'Impossibile rinominare la chat.');
    assert.equal(table.Delete,'Elimina');
    assert.equal(table['Could not delete the message.'],'Impossibile eliminare il messaggio.');
    assert.equal(table['Run code'],'Esegui codice');
    assert.equal(table['Stop code'],'Ferma codice');
    assert.equal(table['Exit code: {code}'],'Codice di uscita: {code}');
  }finally{await fs.rm(home,{recursive:true,force:true});}
});

test('custom Italian labels are preserved when missing keys are filled',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'YAAM-i18n-tooltip-'));
  try {
    const dir=path.join(home,'.YAAM','lang');await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'it.json'),JSON.stringify({lang_name:'Italiano',translations:{'Pause queue':'Ferma la coda','Close panel':'Chiudi questo pannello'}}));
    const result=await loadLanguages(home);
    assert.equal(result.ok,true);
    const table=result.languages.find(language=>language.id==='it').translations;
    assert.equal(table['Pause queue'],'Ferma la coda');
    assert.equal(table['Close panel'],'Chiudi questo pannello');
    assert.equal(table['Resume queue'],'Riprendi coda');
  }finally{await fs.rm(home,{recursive:true,force:true});}
});

test('Markdown View receives contextual Italian/English labels without changing an existing generic View translation',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'YAAM-i18n-markdown-'));
  try {
    const dir=path.join(home,'.YAAM','lang');await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'it.json'),JSON.stringify({lang_name:'Italiano',translations:{View:'Vista',Edit:'Modifica'}}));
    await fs.writeFile(path.join(dir,'en.json'),JSON.stringify({lang_name:'English',translations:{View:'View',Edit:'Edit'}}));
    for(let round=0;round<2;round++){
      const result=await loadLanguages(home);assert.equal(result.ok,true);
      const italian=result.languages.find(language=>language.id==='it').translations;
      const english=result.languages.find(language=>language.id==='en').translations;
      assert.equal(italian.View,'Vista');assert.equal(italian.Edit,'Modifica');
      assert.equal(italian['View Markdown'],'Visualizza');assert.equal(english['View Markdown'],'View');
      const saved=JSON.parse(await fs.readFile(path.join(dir,'it.json'),'utf8'));
      assert.equal(saved.translations.ui_menus.View,'Vista');assert.equal(saved.translations.markdown['View Markdown'],'Visualizza');
    }
  }finally{await fs.rm(home,{recursive:true,force:true});}
});

test('dictation labels load from the translations namespace in Italian and English',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'YAAM-i18n-dictation-'));
  const expected={
    'Spoken language':'Lingua parlata',
    'Detect language automatically':'Rileva automaticamente',
    Italian:'Italiano',English:'Inglese',
    'Maximum recording duration: 5 minutes.':'Durata massima della registrazione: 5 minuti.',
    'The first transcription may take longer while the speech model downloads.':'La prima trascrizione può richiedere più tempo per scaricare il modello vocale.',
    'Recording… Click the microphone to stop.':'Registrazione… Clicca sul microfono per interromperla.',
    'Opening microphone…':'Apertura del microfono…',
    'Transcribing audio…':'Trascrizione audio…',
    'No speech detected. Try speaking closer to the microphone.':'Nessun parlato rilevato. Prova ad avvicinarti al microfono.',
  };
  try {
    const dir=path.join(home,'.YAAM','lang');await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'it.json'),JSON.stringify({lang_name:'Italiano',translations:{chat_composer:{Send:'Manda'}}}));
    await fs.writeFile(path.join(dir,'en.json'),JSON.stringify({lang_name:'English',translations:{chat_composer:{Send:'Submit'}}}));
    const result=await loadLanguages(home);assert.equal(result.ok,true);
    for(const id of ['it','en']) {
      const language=result.languages.find(item=>item.id===id);
      const saved=JSON.parse(await fs.readFile(path.join(dir,`${id}.json`),'utf8'));
      for(const [key,italian] of Object.entries(expected)) {
        assert.equal(language.translations[key],id==='it'?italian:key);
        assert.equal(saved.translations.dictation[key],language.translations[key]);
        assert.equal(Object.hasOwn(saved,key),false);
      }
      assert.equal(language.translations.Send,id==='it'?'Manda':'Submit');
    }
  }finally{await fs.rm(home,{recursive:true,force:true});}
});
