/* Offline integration test of the real project.html + Chat UI.
 * Run: node_modules/.bin/electron tests/chat-ui.electron.cjs
 * No app preload/main, user settings or provider processes are loaded.
 * YAAM_CHAT_UI_TEST_FILTER selects standalone tests by name (regular expression).
 * YAAM_CHAT_UI_TMPDIR and YAAM_CHAT_UI_ARTIFACT_DIR override temporary and output paths.
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const contentTypes = require('./fixtures/content-types.cjs');
const { renderContent, stopContentRenderer } = require('../src/main/content-renderer');
const chatQuotes = require('../src/renderer/js/chat-quotes');
const { createChatStorage } = require('../src/main/chat-storage');
const { chatFile } = require('../src/shared/project-layout');

const scratchRoot = process.env.YAAM_CHAT_UI_TMPDIR || os.tmpdir();
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'YAAM-chat-ui-'));
const linkedChatFolder = path.join(scratch, 'linked-project', 'YAAM-data', 'chats');
app.setPath('userData', path.join(scratch, 'user-data'));
app.setPath('sessionData', path.join(scratch, 'session-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-features', 'AutofillServerCommunication');
const screenshotRoot = process.env.YAAM_CHAT_UI_ARTIFACT_DIR || (process.platform === 'darwin' ? '/private/tmp' : os.tmpdir());
fs.mkdirSync(screenshotRoot, { recursive: true });
const screenshotPath = path.join(screenshotRoot, 'YAAM-chat-ui.png');
const thinkingScreenshotPath = path.join(screenshotRoot, 'YAAM-thinking-ui.png');
const testFilter = process.env.YAAM_CHAT_UI_TEST_FILTER ? new RegExp(process.env.YAAM_CHAT_UI_TEST_FILTER) : null;
const pixelImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=';
function makePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = '0.15 0.35 0.7 rg 32 420 356 80 re f\nBT /F1 17 Tf 32 540 Td (Pagina uno: la baia dei delfini) Tj ET\n';
  objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  let pdf = '%PDF-1.4\n', offsets = [0];
  for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
const rendererRoot = path.resolve(__dirname, '../src/renderer');
const failures = [];
const networkRequests = [];
let win;

function mocks() {
  const data = { notifications: [], interactionNotifications: [], holds: [], calls: [], followups: [], aborts: [], saved: [], saveInputs: [], readingPositionCalls: [], readingPositions: {}, composerStateCalls: [], pendingComposerSaves: [], deletedChatIds: [], renamed: [], confirms: [], archivedSubagents: [], errors: [], chats: {}, requests: [], kb: [], imagesSaved: [], imagesCopied: [], imagesShown: [], latexCopied: [], codesCopied: [], linksOpened: [], imagePreviews: [], documentPreviews: [], filesOpened: [], filesSaved: [], filesPreviewed: [], pendingFilePreviews: [], interactionResponses: [], pendingInteractionResponses: [], slashCalls: [], transcribeCalls: [] };
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const identifierWords = {en:['pineapple','dolphin','coffee'],it:['ananas','delfino','caffè']};
  const identifierLabels = identifier => {
    if (identifier?.custom) return [identifier.custom];
    if (!identifier?.word) return [];
    const index=identifierWords.en.indexOf(identifier.word),suffix=identifier.suffix==='1'?'':identifier.suffix;
    return Object.values(identifierWords).map(words=>(words[index]||identifier.word)+suffix);
  };
  const identifierLabel = identifier => identifier?.custom || identifierLabels(identifier)[window.YAAM.getI18nSync().language==='it'?1:0] || '';
  const identifierFold = value => value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase();
  let onChunk;
  const internetListeners = new Set();
  let offline = false;
  window.addEventListener('error', (event) => data.errors.push(event.message));
  window.addEventListener('unhandledrejection', (event) => data.errors.push(String(event.reason)));
  window.YAAM = {
    isOffline: () => offline,
    onInternetChanged(callback) { internetListeners.add(callback); return () => internetListeners.delete(callback); },
    renderContentSync: payload => window.YAAMRenderingFixture.renderContentSync(payload),
    getSettingsSync: () => ({ theme: 'light', connectors: { openai: 'connected' } }),
    getI18nSync: () => ({ translations: { "Quoted text":"Testo citato", "Remove quote":"Rimuovi citazione", "Model settings":"Impostazioni del modello", "Provider":"Provider", "Model":"Modello", "Effort":"Sforzo", "Close":"Chiudi", "No results":"Nessun risultato", "Decline":"Rifiuta","Run command":"Esegui comando","Change files":"Modifica file","Additional permissions":"Permessi aggiuntivi","Tool permission":"Permesso per lo strumento","Question from the model":"Domanda del modello","User input":"Risposta dell’utente", "Permissions":"Permessi","Ask for approval":"Chiedi approvazione","Automode":"Automode","Requests awaiting your response":"Richieste in attesa della tua risposta","Approval required":"Approvazione richiesta","Your input is needed":"È necessaria una tua risposta","Allow":"Consenti","Deny":"Nega","Send answers":"Invia risposte","Write your answer…":"Scrivi la tua risposta…","Waiting for approval…":"In attesa di approvazione…","Waiting for your response…":"In attesa della tua risposta…","Could not send the response.":"Impossibile inviare la risposta.","This request is no longer pending.":"Questa richiesta non è più in attesa.","Enter an answer for each question.":"Inserisci una risposta per ogni domanda.","Unknown permission mode.":"Modalità dei permessi non riconosciuta.", 'Thinking...': 'Sto pensando...', 'Reasoning and tools':'Ragionamento e strumenti', 'Your messages':'I tuoi messaggi', Preview:'Anteprima', Open:'Apri', Save: 'Salva', Copy:'Copia', Quote:'Cita', Modify:'Modifica', Delete:'Elimina', 'Could not delete the message.':'Impossibile eliminare il messaggio.', 'Could not save the chat.':'Impossibile salvare la chat.', 'Rename chat':'Rinomina chat', 'Chat title':'Titolo della chat', 'Enter a chat title.':'Inserisci un titolo per la chat.', 'Could not rename the chat.':'Impossibile rinominare la chat.', 'Could not quote the text.':'Impossibile citare il testo.', 'Could not copy the text.':'Impossibile copiare il testo.', 'Copy prompt':'Copia prompt', 'Could not preview the file.':'Impossibile visualizzare l’anteprima del file.', 'Could not open the file.':'Impossibile aprire il file.', 'Could not save the file.':'Impossibile salvare il file.', 'Copy LaTeX': 'Copia LaTeX', 'Copy image': 'Copia immagine', 'Show in explorer': 'Mostra in Esplora file', 'Could not show the image.':'Impossibile mostrare l’immagine.', 'Save image': 'Salva immagine', Footnotes: 'Note a piè di pagina', 'Back to reference': 'Torna al riferimento', 'Copy code':'Copia codice', 'Copied!':'Copiato!', Code:'Codice', 'SVG preview':'Anteprima SVG', 'Mention attachment':'Tagga allegato', Attachments:'Allegati', 'No matching attachments':'Nessun allegato corrispondente', Commands:'Comandi', 'No matching commands':'Nessun comando corrispondente', 'Spoken language':'Lingua parlata','Detect language automatically':'Rileva automaticamente',Italian:'Italiano',English:'Inglese','Transcribing audio…':'Trascrizione audio…','Recording… Click the microphone to stop.':'Registrazione… Clicca sul microfono per interromperla.','Opening microphone…':'Apertura del microfono…', Microphone:'Microfono', 'Choose a microphone':'Scegli un microfono', 'No microphones found.':'Nessun microfono trovato.', Confirm:'Conferma', Cancel:'Annulla', 'Stop recording':'Interrompi registrazione', 'Schedule send':'Programma invio', 'Date and time':'Data e ora', 'Scheduled messages':'Messaggi sospesi', 'Editing scheduled message':'Modifica messaggio sospeso', 'Choose a send time.':'Scegli data e ora di invio.', 'The send time must be in the future.':'L’ora di invio deve essere nel futuro.' }, language: 'it', languages: [] }),
    listProviderModels: async () => ({ ok: true, defaultModel: 'gpt-5.4', models: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'] }], efforts: ['low', 'medium', 'high', 'xhigh'] }),
    slashCommands: async (provider) => {
      data.slashCalls.push(provider);
      return { ok: true, commands: data.slashCommands || [
        { name: '/doctor', usage: '/doctor', description: 'Check the health of your Claude Code installation.', aliases: [], parameters: [] },
        { name: '/mcp', usage: '/mcp', description: 'Configure and manage MCP servers', aliases: [], parameters: [] },
        { name: '/attach', usage: '/attach <id>', description: 'Open a background session', aliases: [], parameters: [{ name: 'id', optional: false }] },
        { name: '/plugin', usage: '/plugin', description: 'Manage Claude Code plugins', aliases: ['/plugins'], parameters: [] },
      ] };
    },
    requestMicrophoneAccess: async () => ({ ok: true }),
    transcribeAudio: async payload => {
      data.transcribeCalls.push({ mime: payload?.mime, language: payload?.language, bytes: payload?.bytes?.byteLength || 0 });
      if (data.holdTranscription) await new Promise(resolve => {data.releaseTranscription=resolve;});
      return data.transcribeResult || { ok: true, text: 'ciao dal microfono', errors: [] };
    },
    onChatChunk: (callback) => { onChunk = callback; return () => {}; },
    clearChatNotifications: async id => { (data.clearedNotifications ||= []).push(id); return { ok: true }; },
    onOpenChat: callback => { data.openNotification = callback; return () => {}; },
    notifyResponse: async payload => { data.notifications.push(clone(payload)); return { shown: true }; },
    notifyInteraction: async payload => { data.interactionNotifications.push(clone(payload)); return { shown: true }; },
    holdChatSession: async (conversationId, held) => { data.holds.push({ conversationId, held }); return { ok: true, held, applied: true }; },
    respondChatInteraction: async payload => {
      data.interactionResponses.push(clone(payload));
      if (data.holdInteractionResponse) return new Promise(resolve => data.pendingInteractionResponses.push(resolve));
      return data.interactionResponseResult || { ok: true };
    },
    runChat: (payload) => {
      data.calls.push(clone(payload));
      return new Promise(resolve => data.requests.push({ payload, resolve, stdout: '' }));
    },
    followupChat: async payload => {
      data.followups.push(clone(payload));
      const request = data.requests.find(item => item.payload.requestId === payload.activeRequestId);
      if (!request || request.finished) return {ok:false,detail:'The current response has finished.'};
      if (['provider','model','effort','permissionMode'].some(key => request.payload[key] !== payload[key])) {
        return {ok:false,detail:'The provider configuration differs from the current response.'};
      }
      if (data.followupResult) return clone(data.followupResult);
      if (data.holdFollowup) await new Promise((resolve,reject) => {data.releaseFollowup=resolve;data.rejectFollowup=reject;});
      return {ok:true,accepted:true,requestId:payload.requestId,activeRequestId:payload.activeRequestId};
    },
    abortChat: async (requestId) => {
      data.aborts.push(requestId);
      if (data.rejectFollowup) {data.rejectFollowup(new Error('Follow-up cancelled.'));delete data.rejectFollowup;}
      const request = data.requests.find(item => item.payload.requestId === requestId);
      request.finished = true;
      request.resolve({ ok: false, cancelled: true, stdout: request.stdout });
      return { ok: true, stopped: true };
    },
    saveChat: async (chat) => {
      data.saveInputs.push(clone(chat));
      if (data.deletedChatIds.includes(chat.id)) return {ok:true,id:chat.id,deleted:true};
      if (data.failNextSave) { data.failNextSave -= 1; return {ok:false,errorKey:'Could not save the chat.'}; }
      const existing = data.chats[chat.id];
      const promoted = existing?.draftOnly && chat.messages.some(item => item.role === 'user');
      const title = (promoted && !existing.titleEdited ? '' : existing?.title) || chat.messages.find(item => item.role === 'user')?.content.slice(0, 50) || chat.title || 'Chat';
      data.chats[chat.id] = { ...clone(chat), title };
      if (existing?.readingPosition) data.chats[chat.id].readingPosition = clone(existing.readingPosition);
      if (existing?.composerState) data.chats[chat.id].composerState = clone(existing.composerState);
      if (existing?.identifier) data.chats[chat.id].identifier = clone(existing.identifier);
      if (existing?.identifierColor) data.chats[chat.id].identifierColor = existing.identifierColor;
      if (existing?.draftOnly && !promoted) data.chats[chat.id].draftOnly = true;
      else delete data.chats[chat.id].draftOnly;
      if (existing?.titleEdited) data.chats[chat.id].titleEdited = true;
      data.saved.push(clone(data.chats[chat.id]));
      return { ok: true, id: chat.id, title };
    },
    saveChatReadingPosition: async (id, position) => {
      data.readingPositionCalls.push({ id, position: clone(position) });
      if (!data.chats[id]) return { ok: true, id, missing: true };
      data.readingPositions[id] = clone(position);
      data.chats[id].readingPosition = clone(position);
      return { ok: true, id };
    },
    saveChatComposerState: async (id, state, seed) => {
      const captured = clone(state);
      data.composerStateCalls.push({id,state:captured,...(seed?{seed:clone(seed)}:{})});
      if (data.holdComposerSave === id) await new Promise(resolve => data.pendingComposerSaves.push(resolve));
      if (data.deletedChatIds.includes(id)) return {ok:true,id,deleted:true};
      const draft = captured?.draft;
      const hasContent = value => Boolean(value?.draft?.text?.trim() || value?.draft?.quotes?.length || value?.draft?.attachments?.length
        || value?.draft?.kb?.length || value?.queue?.pending?.length || value?.edit || value?.scheduled?.length);
      if (!data.chats[id]) {
        if (!hasContent(captured)) return {ok:true,id,missing:true};
        const title = String(draft?.text || draft?.quotes?.[0] || draft?.attachments?.[0]?.name || draft?.kb?.[0]?.name || 'Chat')
          .replace(/\s+/g, ' ').trim().slice(0, 60) || 'Chat';
        data.chats[id] = { id, title, createdAt: seed?.createdAt || '2026-09-16T10:00:00.000Z', updatedAt: '2026-09-16T10:00:00.000Z',
          provider: draft.provider, model: draft.model, effort: draft.effort, permissionMode: draft.permissionMode,
          kb: clone(draft.kb || []), messages: [], draftOnly: true, composerState: captured };
        data.saved.push(clone(data.chats[id]));
        return {ok:true,id,created:true,title};
      }
      const chat = data.chats[id];
      if (seed?.discardIfEmpty && chat.draftOnly && !chat.messages?.length && !chat.titleEdited && !chat.pinned &&
          !chat.avatarEmoji && !chat.identifier?.custom && hasContent(chat.composerState) && !hasContent(captured)) {
        delete data.chats[id];
        return {ok:true,id,discarded:true};
      }
      data.chats[id].composerState = captured;
      if (data.chats[id].draftOnly && !data.chats[id].titleEdited) {
        const title = String(draft?.text || draft?.quotes?.[0] || draft?.attachments?.[0]?.name || draft?.kb?.[0]?.name || data.chats[id].title)
          .replace(/\s+/g, ' ').trim().slice(0, 60) || data.chats[id].title;
        data.chats[id].title = title;
        data.chats[id].provider = draft.provider;
        data.chats[id].model = draft.model;
        data.chats[id].effort = draft.effort;
        data.chats[id].permissionMode = draft.permissionMode;
        data.chats[id].kb = clone(draft.kb || []);
      }
      return {ok:true,id,title:data.chats[id].title};
    },
    renameChat: async (id, title, changes) => {
      data.renamed.push({id,title,...(changes&&Object.keys(changes).length?{changes:clone(changes)}:{})});
      if (data.renameResult) return clone(data.renameResult);
      if (!data.chats[id]) return {ok:false,errorKey:'Could not rename the chat.'};
      if (changes&&Object.hasOwn(changes,'identifier')) {
        if(typeof changes.identifier!=='string'||!/^[A-Za-z0-9]{1,50}$/.test(changes.identifier))return {ok:false,errorKey:'Use 1–50 letters (A–Z) or numbers for the chat identifier.',errorField:'identifier'};
        const wanted=identifierFold(changes.identifier);
        if(Object.values(data.chats).some(chat=>chat.id!==id&&identifierLabels(chat.identifier).some(label=>identifierFold(label)===wanted)))return {ok:false,errorKey:'This chat identifier is already in use.',errorField:'identifier'};
      }
      if(changes&&Object.hasOwn(changes,'identifierColor')&&!/^#[a-f0-9]{6}$/i.test(changes.identifierColor))return {ok:false,errorKey:'Choose a valid identifier color.',errorField:'identifierColor'};
      const stored={...data.chats[id],title:title.trim(),...(changes===undefined||title.trim()!==data.chats[id].title?{titleEdited:true}:{}),...(changes?.identifier?{identifier:{custom:changes.identifier}}:{}),...(changes?.identifierColor?{identifierColor:changes.identifierColor.toLowerCase()}:{})};data.chats[id]=stored;
      return {ok:true,id,title:stored.title,...(changes!==undefined?{titleEdited:stored.titleEdited===true}:{}),...(stored.identifier?{identifier:clone(stored.identifier),identifierLabel:identifierLabel(stored.identifier)}:{}),...(stored.identifierColor?{identifierColor:stored.identifierColor}:{})};
    },
    listChats: async () => ({ ok: true, chats: Object.values(data.chats).map(chat=>{
      const last = [...(chat.messages || [])].reverse().find(item => item?.role === 'assistant');
      return {...clone(chat), ...(chat.identifier ? { identifierLabel: identifierLabel(chat.identifier) } : {}),
        ...(last?.status === 'error' ? { error: true } : {})};
    }) }),
    loadChat: async (id) => data.chats[id] ? ({ ok: true, chat: clone(data.chats[id]) }) : ({ ok: false, missing: true }),
    deleteChat: async (id) => { data.deletedChatIds.push(id);delete data.chats[id];return {ok:true}; },
    // Mirrors chat-storage.archiveSubagent: only a subagent the parent marked
    // completed can be archived, and the saved parent records the dismissal.
    archiveSubagent: async (id, agentId) => {
      data.archivedSubagents.push({ id, agentId });
      const chat = data.chats[id], agents = window.YAAMChatSubagents;
      if (!chat || chat.subagentOrigin) return { ok: false, errorKey: 'Could not archive the subagent.' };
      const item = agents.archive(chat.messages, [], chat.dismissedSubagents).find(entry => agents.idsOf(entry).has(agentId));
      if (!item || item.status !== 'completed' || !item.resolution) return { ok: false, errorKey: 'Only completed subagents can be archived.' };
      chat.dismissedSubagents = agents.dismiss(chat.dismissedSubagents, item);
      const generation = 'archive-generation-' + data.archivedSubagents.length;
      chat.subagentDeletionVersion = generation;
      return { ok: true, dismissedSubagents: clone(chat.dismissedSubagents), continuationIds: [], generation };
    },
    confirm: async (...args) => { data.confirms.push(args); return true; },
    showError: async (_title, message) => data.errors.push(message),
    chooseChatFiles: async () => [{ name: 'notes.txt', path: '/offline/notes.txt' }],
    droppedChatFilePath: file => file?.path || "",
    importChatFiles: async paths => (paths || []).map(filePath => ({ path: filePath, name: String(filePath).split("/").pop() })),
    previewChatImage: async () => ({ ok: false, errorKey: 'Could not preview the image.' }),
    previewChatDocument: async (source) => {
      data.documentPreviews.push(source);
      return { ok: false, errorKey: 'Could not preview the file.' };
    },
    saveChatImage: async (image) => { data.imagesSaved.push(clone(image)); return { ok: true }; },
    copyChatImage: async (image) => { data.imagesCopied.push(clone(image)); return { ok: true }; },
    showChatImage: async (image) => { data.imagesShown.push(clone(image)); return data.showImageResult || { ok: true }; },
    copyChatLatex: async (source) => { data.latexCopied.push(source); return { ok: true }; },
    copyOutputCode: async (source) => { data.codesCopied.push(source); return { ok: true }; },
    openOutputLink: async (source) => { data.linksOpened.push(source); return { ok: true }; },
    openOutputFile: async (source) => { data.filesOpened.push(source); return data.fileOpenResult || { ok:true }; },
    saveOutputFile: async (source) => { data.filesSaved.push(source); return data.fileSaveResult || { ok:true }; },
    canPreviewOutputFiles: true,
    loadOutputPreview: async () => ({ok:true, kind:'reference', html:'', d3:'', noticeKey:'Preview unavailable'}),
    loadDocumentPreview: async (source) => {
      data.filesPreviewed.push(source);
      if(data.holdFilePreview)return new Promise(resolve=>data.pendingFilePreviews.push(resolve));
      return data.filePreviewResult || {ok:true,kind:'text',name:source.split(/[\\/]/).pop(),text:'Contenuto documento di prova.'};
    },
    cancelDocumentPreview: async () => ({ok:true}),
  };
  const fakeTracks = [{ stop() { data.micStops = (data.micStops || 0) + 1; } }];
  const fakeMediaDevices = {
    getUserMedia: async constraints => {
      data.micConstraints = clone(constraints);
      return { getTracks: () => fakeTracks };
    },
    enumerateDevices: async () => data.microphones || [
      { kind: 'audioinput', deviceId: 'mic-usb', label: 'USB Microphone' },
      { kind: 'audiooutput', deviceId: 'speakers', label: 'Speakers' },
    ],
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: fakeMediaDevices });
  window.MediaRecorder = class {
    static isTypeSupported(type) { return String(type).startsWith('audio/webm'); }
    constructor(stream, options) {
      this.stream = stream;
      this.mimeType = options?.mimeType || 'audio/webm';
      this.state = 'inactive';
      this._listeners = {};
    }
    addEventListener(type, listener) { this._listeners[type] = listener; }
    start() {
      this.state = 'recording';
      data.recorders = (data.recorders || 0) + 1;
    }
    stop() {
      this.state = 'inactive';
      this._listeners.dataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: this.mimeType }) });
      this._listeners.stop?.();
    }
  };
  window.kbDisplayName = item => item.name || item.path;
  const quotedI18n = window.YAAM.getI18nSync;
  window.YAAM.getI18nSync = () => { const value = quotedI18n(); return { ...value, translations: { ...value.translations,
    'Quoted message is no longer available.': 'Il messaggio citato non è più disponibile.' } }; };
  window.kbIconClass = () => 'kb-icon-file';
  window.kbItemId = item => item.path || item.name;
  window.YAAMKbPicker = { open: (_selected, confirm) => confirm(clone(data.kb)) };
  window.fixture = {
    data,
    setOffline(value) {
      offline = value;
      for (const listener of internetListeners) listener(value);
    },
    emit(index, text, extra = {}) {
      const request = data.requests[index];
      request.stdout += text;
      onChunk({ requestId: request.payload.requestId, stream: 'stdout', text, ...extra });
    },
    interaction(index, interaction) {
      onChunk({ requestId: data.requests[index].payload.requestId, stream: 'interaction', interaction });
    },
    subagent(index, subagent) {
      onChunk({ requestId: data.requests[index].payload.requestId, stream: 'subagent', subagent });
    },
    session(index, status) {
      onChunk({ requestId: data.requests[index].payload.requestId, stream: 'session', status });
    },
    resolveSubagent(index, resolution) {
      onChunk({ requestId: data.requests[index].payload.requestId, stream: 'subagent_resolution', resolution });
    },
    context(index, context) {
      onChunk({ requestId: data.requests[index].payload.requestId, stream: 'context', context: {usedKnown:true,totalEstimated:false,...context} });
    },
    finish(index, text, extra = {}) {
      const request = data.requests[index];
      request.finished = true;
      request.resolve({ ok: true, stdout: text ?? request.stdout, output: text ?? request.stdout, ...extra });
    },
    // Typing updates Send and Queue on the next frame (chat.js): await
    // fixture.settle() before clicking them.
    input(text) {
      const input = document.getElementById('chat-input');
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    },
    enter(text) {
      this.input(text);
      document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    },
    click(selector) {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`Missing control: ${selector}`);
      element.click();
    },
    queued() { return [...document.querySelectorAll('.chat-queue-text')].map(item => item.textContent); },
    quotes(scope = document) { return [...scope.querySelectorAll('.chat-composer-quote-text')].map(item => item.textContent); },
    queueAction(text, action) {
      const row = [...document.querySelectorAll('.chat-queue-item')].find(item => item.querySelector('.chat-queue-text').textContent === text);
      if (!row) throw new Error(`Missing queue item: ${text}`);
      row.querySelector(`.chat-queue-icon--${action}`).parentElement.click();
    },
    async openMentionChat(id, extra = {}) {
      const seed = {id,title:id,provider:'claude',model:'claude-a',effort:'medium',messages:[],...extra};
      fixture.data.chats[id] = seed; window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + id + '"] .chat-history-open'); await fixture.settle();
      document.getElementById('chat-input').focus();
    },
    async quoteMenu(selector, selectedText, from = 0) {
      const node=document.querySelector(selector);
      if(!node)throw new Error('Missing quote source: '+selector);
      const text=selectedText ?? node.textContent,start=node.textContent.indexOf(text,from);
      if(start<0||!text)throw new Error('Quote text not found');
      const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT),nodes=[];
      for(let item=walker.nextNode();item;item=walker.nextNode())nodes.push(item);
      const position=offset=>{for(const item of nodes){if(offset<=item.length)return[item,offset];offset-=item.length}throw new Error('Quote offset out of bounds')};
      const range=document.createRange();range.setStart(...position(start));range.setEnd(...position(start+text.length));
      node.scrollIntoView({block:'center'});await this.settle();
      const selection=getSelection();selection.removeAllRanges();selection.addRange(range);const selected=selection.toString();
      const thread=document.getElementById('chat-thread').getBoundingClientRect();
      const rect=[...range.getClientRects()].find(rect=>rect.width>0&&rect.height>0&&rect.bottom>thread.top&&rect.top<thread.bottom);
      if(!rect)throw new Error('Quote selection has no visible rectangle');
      const x=(Math.max(rect.left,thread.left)+Math.min(rect.right,thread.right))/2,y=(Math.max(rect.top,thread.top)+Math.min(rect.bottom,thread.bottom))/2;
      node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:x,clientY:y}));
      const menu=document.getElementById('chat-media-menu'),button=menu.querySelector('[data-chat-media-action="quote"]'),box=menu.getBoundingClientRect();
      return {selected,label:button?.getAttribute('aria-label'),role:button?.getAttribute('role'),visible:!menu.classList.contains('hidden')&&Boolean(button)&&!button.hidden&&!button.classList.contains('hidden'),bounded:box.left>=0&&box.top>=0&&box.right<=innerWidth&&box.bottom<=innerHeight};
    },
    clickQuote() { this.click('#chat-media-menu [data-chat-media-action="quote"]'); },
    quoteVisible() {
      const menu=document.getElementById('chat-media-menu'),button=menu.querySelector('[data-chat-media-action="quote"]');
      return !menu.classList.contains('hidden')&&Boolean(button)&&!button.hidden&&!button.classList.contains('hidden');
    },
    async settle() { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); },
    async until(check) {
      const end = performance.now() + 3000;
      while (!check()) {
        if (performance.now() > end) throw new Error('Timed out waiting for '+check.toString()+': '+JSON.stringify({calls:data.calls.length,
          selected:document.querySelector('.chat-history-item.is-current')?.dataset.chatId,
          model:document.getElementById('chat-model')?.value,modelDisabled:document.getElementById('chat-model')?.disabled,
          sendDisabled:document.getElementById('chat-send')?.disabled,draft:document.getElementById('chat-input')?.value?.slice(0,100)}));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await this.settle();
    },
  };
}

function page(script) { return win.webContents.executeJavaScript(script, true); }
async function test(name, run) {
  if (testFilter && !testFilter.test(name) && name !== 'no application or promise errors occurred') return;
  try { await run(); process.stdout.write(`PASS ${name}\n`); }
  catch (error) { failures.push({ name, message: error.message }); process.stdout.write(`FAIL ${name}: ${error.message}\n`); }
}

async function main() {
  await app.whenReady();
  const renderingPreload = path.join(scratch, 'rendering-preload.cjs');
  fs.writeFileSync(renderingPreload, `const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('YAAMRenderingFixture', {renderContent: payload => ipcRenderer.invoke('fixture:render-async', payload), renderContentSync: payload => ipcRenderer.sendSync('fixture:render-content', payload), persistChat: (chat, options) => ipcRenderer.invoke('fixture:persist-linked-chat', chat, options), loadChat: id => ipcRenderer.invoke('fixture:load-linked-chat', id)});`);
  ipcMain.on('fixture:render-content', async (event, payload) => { event.returnValue = await renderContent(payload); });
  ipcMain.handle('fixture:render-async', (_event, payload) => renderContent(payload));
  const linkedStore = createChatStorage({ useWorker: false });
  const rewindStore = createChatStorage();
  ipcMain.handle('fixture:persist-linked-chat', (_event, chat, options) =>
    (options?.checkpoint ? rewindStore : linkedStore).save(linkedChatFolder, chat));
  ipcMain.handle('fixture:load-linked-chat', async (_event, id) => ({ ok: true, chat: JSON.parse(await fs.promises.readFile(chatFile(linkedChatFolder, id), 'utf8')) }));
  win = new BrowserWindow({ width: 1100, height: 720, useContentSize: true, show: false, webPreferences: { preload: renderingPreload, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: `offline-chat-ui-${Date.now()}` } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => { networkRequests.push(details.url); callback({ cancel: true }); });
  let html = fs.readFileSync(path.join(rendererRoot, 'project.html'), 'utf8');
  html = html.replace(/<script src="js\/(?:workflow|kb-explorer)\.js"><\/script>/g, '');
  html = html.replace('<head>', `<head><base href="${pathToFileURL(rendererRoot + path.sep).href}"><script>(${mocks.toString()})();</script>`);
  const fixturePath = path.join(scratch, 'project-offline.html');
  fs.writeFileSync(fixturePath, html);
  await win.loadFile(fixturePath);
  await page(`(async () => {
    document.getElementById('workflow-view').classList.add('hidden');
    for (const id of ['chat-view', 'chat-history', 'chat-history-divider']) document.getElementById(id).classList.remove('hidden');
    document.getElementById('nav-workflow').classList.remove('menu-active');
    document.getElementById('nav-chat').classList.add('menu-active');
    window.YAAMChat.show();
    await fixture.until(() => document.getElementById('chat-model').value === 'gpt-5.4');
  })()`);

  if (testFilter) await page(`(()=>{
    fixture.catalogs={
      openai:{ok:true,defaultModel:'gpt-a',models:[{id:'gpt-a',efforts:['low','high']},{id:'gpt-b',efforts:['high','xhigh']}],efforts:['low','high']},
      claude:{ok:true,defaultModel:'claude-a',models:[{id:'claude-a',efforts:['low','medium','high']},{id:'claude-b',efforts:['medium','max']}],efforts:['low','medium','high']},
      grok:{ok:true,defaultModel:'grok-a',models:[{id:'grok-a',efforts:['low','high']}],efforts:['low','high']}
    };
    window.YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected',claude:'connected',grok:'connected'}});
    window.YAAM.listProviderModels=async id=>fixture.catalogs[id];
    fixture.selectEffort=value=>{const control=document.getElementById('chat-effort');control.value=String(value);control.dispatchEvent(new Event('input',{bubbles:true}));};
    fixture.selectModel=value=>{const control=document.getElementById('chat-model');control.value=value;control.dispatchEvent(new Event('change',{bubbles:true}));};
    fixture.selectProvider=id=>{if(document.getElementById('chat-provider-button').getAttribute('aria-expanded')!=='true')fixture.click('#chat-provider-button');[...document.querySelectorAll('.chat-provider-option')].find(button=>button.textContent==={openai:'OpenAI',claude:'Claude',grok:'Grok'}[id]).click();};
    fixture.renameRow=id=>document.querySelector('[data-chat-id="'+id+'"]');
    fixture.renameDraft=()=>({id:document.querySelector('.chat-history-item.is-current')?.dataset.chatId,text:document.getElementById('chat-input').value,files:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent),provider:document.getElementById('chat-provider-button').textContent,model:document.getElementById('chat-model').value,effort:document.getElementById('chat-effort').getAttribute('aria-valuetext'),queue:fixture.queued(),calls:fixture.data.calls.length});
    fixture.mentionMarks=()=>[...document.querySelectorAll('#chat-input-highlights .chat-mention')].map(node=>node.textContent);
    fixture.mentionKey=key=>document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
    fixture.currentRequest=index=>JSON.parse(fixture.data.calls[index].prompt.split('Current user message (JSON):')[1]);
  })()`);

  await test('exhausted chat identifiers show localized errors before any provider starts, including renamed drafts', async () => {
    const key = 'All chat identifiers are in use. Delete some chats before creating a new one.';
    const italian = 'Tutti gli identificativi delle chat sono in uso. Cancella alcune chat prima di crearne una nuova.';
    for (const language of ['it', 'en']) for (const titleEdited of [false, true]) {
      const result = await page(`(async () => {
        const key = ${JSON.stringify(key)}, expected = ${JSON.stringify(language === 'it' ? italian : key)};
        const oldI18n = YAAM.getI18nSync, oldSave = YAAM.saveChat;
        YAAM.getI18nSync = () => ({...oldI18n(), language: ${JSON.stringify(language)}, translations: {...oldI18n().translations, [key]: expected}});
        window.dispatchEvent(new Event('YAAM:language-changed'));
        const id = 'capacity-${language}-${titleEdited}';
        try {
          // Use the fixture's connected provider. A disconnected draft now waits
          // for an explicit provider selection instead of switching on its own.
          await fixture.openMentionChat(id, {draftOnly: true, titleEdited: ${titleEdited}, title: 'Named draft',
            provider:'openai', model:'gpt-5.4'});
          const before = fixture.data.calls.length;
          YAAM.saveChat = async chat => chat.id === id ? {ok:false, errorKey:key, identifierExhausted:true} : oldSave(chat);
          fixture.input('Capacity must reject this prompt');
          await fixture.until(() => !document.getElementById('chat-send').disabled);
          fixture.click('#chat-send');
          await fixture.until(() => [...document.querySelectorAll('.chat-error')].some(node => node.textContent.includes(expected)));
          await fixture.settle();
          return {started: fixture.data.calls.length - before, saved: fixture.data.saved.some(row => row.id === id && row.messages.some(m => m.role === 'user'))};
        } finally {
          YAAM.saveChat = oldSave; YAAM.getI18nSync = oldI18n;
          window.dispatchEvent(new Event('YAAM:language-changed'));
        }
      })()`);
      assert.equal(result.started, 0, language + ' titleEdited=' + titleEdited);
      assert.equal(result.saved, false);
    }
  });

  await test('file citations render as inline previews, and their fallback card shows localized filenames and opens/saves only on explicit clicks', async()=>{
    const target='/Users/example/Desktop/testYAAM/outputs/excel-casuale-20260914/souvenir-della-baia.xlsx';
    const source=`:codex-file-citation{path="${target}" purpose="output"}`;
    const result=await page(`(async()=>{
      const holder=document.createElement('div');holder.className='chat-bubble-assistant markdown-body';holder.id='output-file-ui-fixture';holder.style.maxWidth='280px';
      holder.innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)});
      const citation={previews:[...holder.querySelectorAll('.markdown-artifact-preview')].map(figure=>figure.dataset.previewPath),cards:holder.querySelectorAll('.markdown-output-file').length,raw:holder.textContent.includes(':codex-file-citation')};
      // The shared card is what an inline preview falls back to (output-preview.js).
      holder.innerHTML=YAAMRenderRequest('fallback',${JSON.stringify(target)});document.getElementById('chat-thread').append(holder);
      const card=holder.querySelector('.markdown-output-file'),open=card.querySelector('[data-output-file-action="open"]'),save=card.querySelector('[data-output-file-action="save"]'),status=card.querySelector('.markdown-output-action-status');
      const initial={name:card.querySelector('.markdown-output-file-name').textContent,path:card.dataset.outputPath,buttons:[...card.querySelectorAll('[data-output-file-action]')].map(button=>button.textContent.trim()),opened:fixture.data.filesOpened.length,saved:fixture.data.filesSaved.length,previewed:fixture.data.filesPreviewed.length,raw:holder.textContent.includes(':codex-file-citation'),overflow:card.scrollWidth>card.clientWidth+1};
      open.click();await fixture.until(()=>fixture.data.filesOpened.length===1&&!open.disabled);
      save.click();await fixture.until(()=>fixture.data.filesSaved.length===1&&!save.disabled);
      fixture.data.fileSaveResult={ok:true,canceled:true};save.click();await fixture.until(()=>fixture.data.filesSaved.length===2&&!save.disabled);
      const canceled={hidden:status.hidden,error:status.classList.contains('is-error')};
      fixture.data.fileOpenResult={ok:false,errorKey:'Could not open the file.'};open.click();await fixture.until(()=>!status.hidden&&!open.disabled);
      const failure={text:status.textContent,error:status.classList.contains('is-error')};
      delete fixture.data.fileOpenResult;delete fixture.data.fileSaveResult;
      open.click();await fixture.until(()=>fixture.data.filesOpened.length===3&&!open.disabled);
      const recovered=status.hidden;
      const originalI18n=window.YAAM.getI18nSync;window.YAAM.getI18nSync=()=>({translations:{},language:'en',languages:[]});
      const workflow=document.getElementById('execution-output');workflow.innerHTML=YAAMRenderRequest('fallback',${JSON.stringify(target)});workflow.style.maxWidth='280px';const workflowDialog=document.getElementById('execution-dialog');workflowDialog.showModal();await fixture.settle();
      const sharedCard=workflow.querySelector('.markdown-output-file'),shared={name:workflow.querySelector('.markdown-output-file-name').textContent,buttons:[...workflow.querySelectorAll('[data-output-file-action]')].map(button=>button.textContent.trim()),path:sharedCard.dataset.outputPath,overflow:sharedCard.scrollWidth>sharedCard.clientWidth+1};
      const workflowOpen=workflow.querySelector('[data-output-file-action="open"]'),workflowSave=workflow.querySelector('[data-output-file-action="save"]');workflowOpen.click();await fixture.until(()=>fixture.data.filesOpened.length===4&&!workflowOpen.disabled);workflowSave.click();await fixture.until(()=>fixture.data.filesSaved.length===3&&!workflowSave.disabled);
      workflowDialog.close();workflow.replaceChildren();workflow.style.maxWidth='';window.YAAM.getI18nSync=originalI18n;await fixture.settle();
      return {citation,initial,canceled,failure,recovered,shared,opened:[...fixture.data.filesOpened],saved:[...fixture.data.filesSaved]};
    })()`);
    assert.deepEqual(result.citation,{previews:[target],cards:0,raw:false});
    assert.deepEqual(result.initial,{name:'souvenir-della-baia.xlsx',path:target,buttons:['Anteprima','Apri','Salva'],opened:0,saved:0,previewed:0,raw:false,overflow:false});
    assert.deepEqual(result.canceled,{hidden:true,error:false});assert.deepEqual(result.failure,{text:'Impossibile aprire il file.',error:true});assert.equal(result.recovered,true);
    assert.deepEqual(result.shared,{name:'souvenir-della-baia.xlsx',buttons:['Preview','Open','Save'],path:target,overflow:false});assert.deepEqual(result.opened,[target,target,target,target]);assert.deepEqual(result.saved,[target,target,target]);
    await page(`(async()=>{await Promise.all(document.getElementById('execution-dialog').getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})));await fixture.settle()})()`);
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-excel-card-preview.png'),(await win.webContents.capturePage()).toPNG());
    await page(`document.getElementById('output-file-ui-fixture').remove()`);
  });

  await test('document citations render as inline previews, and their fallback cards open the bundled viewer only on click, remain bounded, and respect bridge capability',async()=>{
    const prefix='/Users/example/Desktop/testYAAM/output/';
    const documents=[
      {name:'relazione.pdf',label:'Leggi il rapporto PDF'},
      {name:'documento.docx',label:'Documento Word completo'},
      {name:'documento-storico.doc'},
      {name:'bilancio-storico.xls'},
      {name:'bilancio.xlsx'},
    ].map(item=>({...item,path:prefix+item.name,source:item.label?`[${item.label}](sandbox:${prefix+item.name})`:`:codex-file-citation{path="${prefix+item.name}" purpose="output"}`}));
    const source=documents.map(item=>item.source).join('\n\n');
    const results=await page(`(async()=>{
      const documents=${JSON.stringify(documents)},results=[];const beforeOpened=fixture.data.filesOpened.length,beforeSaved=fixture.data.filesSaved.length;
      // Links and citations render as inline previews captioned with their labels;
      // the shared card below is what a preview falls back to (output-preview.js).
      const figures=document.createElement('div');figures.innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)});
      const inline=[...figures.querySelectorAll('.markdown-artifact-preview')].map(figure=>({path:figure.dataset.previewPath,caption:figure.querySelector('figcaption')?.textContent||''}));
      const cardsHtml=documents.map(item=>YAAMRenderRequest('fallback',item.path)).join('');
      for(const surface of ['chat-thread','execution-output']) {
        const host=document.createElement('div');host.className='markdown-body';host.style.maxWidth='280px';host.innerHTML=cardsHtml;document.getElementById(surface).append(host);
        const dialog=document.getElementById('execution-dialog');if(surface==='execution-output')dialog.showModal();await fixture.settle();
        const cards=[...host.querySelectorAll('.markdown-output-file')],beforePreview=fixture.data.filesPreviewed.length;
        const rendered=cards.map(card=>({name:card.querySelector('.markdown-output-file-name').textContent,path:card.dataset.outputPath,text:card.textContent,buttons:[...card.querySelectorAll('[data-output-file-action]')].filter(button=>!button.hidden).map(button=>button.textContent.trim()),overflow:card.scrollWidth>card.clientWidth+1}));
        // Document loader mock stays pending until explicitly resolved. A second
        // click or neighboring Open/Save click must not dispatch another action.
        const card=cards[0],preview=card.querySelector('[data-output-file-action="preview"]'),status=card.querySelector('.markdown-output-action-status');fixture.data.holdFilePreview=true;preview.click();
        await fixture.until(()=>fixture.data.pendingFilePreviews.length===1);
        const pending={disabled:[...card.querySelectorAll('[data-output-file-action]')].every(button=>button.disabled),count:fixture.data.filesPreviewed.length-beforePreview};
        preview.click();card.querySelector('[data-output-file-action="open"]').click();card.querySelector('[data-output-file-action="save"]').click();
        pending.afterExtraClicks=fixture.data.filesPreviewed.length-beforePreview;
        fixture.data.holdFilePreview=false;fixture.data.pendingFilePreviews.shift()({ok:true,kind:'text',name:documents[0].name,text:'Contenuto documento di prova.'});await fixture.until(()=>!preview.disabled);
        const succeeded={hidden:status.hidden,error:status.classList.contains('is-error'),viewer:document.getElementById('document-preview').open};window.YAAMDocumentPreview.close();
        fixture.data.filePreviewResult={ok:false,errorKey:'Could not preview the file.'};preview.click();await fixture.until(()=>!preview.disabled&&!status.hidden);
        const failed={text:status.textContent,error:status.classList.contains('is-error')};window.YAAMDocumentPreview.close();delete fixture.data.filePreviewResult;
        preview.click();await fixture.until(()=>!preview.disabled&&status.hidden);window.YAAMDocumentPreview.close();
        for(const next of cards.slice(1)){const button=next.querySelector('[data-output-file-action="preview"]');button.click();await fixture.until(()=>!button.disabled);window.YAAMDocumentPreview.close()}
        const calls=fixture.data.filesPreviewed.slice(beforePreview);
        window.YAAM.canPreviewOutputFiles=false;
        const unsupported=document.createElement('div');unsupported.innerHTML=cardsHtml;host.append(unsupported);await fixture.settle();
        const withoutCapability=[...unsupported.querySelectorAll('.markdown-output-file')].map(card=>({preview:[...card.querySelectorAll('[data-output-file-action="preview"]')].filter(button=>!button.hidden&&getComputedStyle(button).display!=='none').length,actions:[...card.querySelectorAll('[data-output-file-action]')].filter(button=>!button.hidden&&getComputedStyle(button).display!=='none').map(button=>button.dataset.outputFileAction)}));
        window.YAAM.canPreviewOutputFiles=true;
        const textFile=document.createElement('div');textFile.innerHTML=YAAMRenderRequest('fallback','/Users/example/Desktop/testYAAM/output/notes.zip');host.append(textFile);await fixture.settle();
        const unsupportedType=textFile.querySelectorAll('[data-output-file-action="preview"]').length;
        if(surface==='execution-output')dialog.close();host.remove();await fixture.settle();
        results.push({surface,rendered,pending,succeeded,failed,calls,withoutCapability,unsupportedType});
      }
      return {inline,results,opened:fixture.data.filesOpened.length-beforeOpened,saved:fixture.data.filesSaved.length-beforeSaved};
    })()`);
    assert.deepEqual(results.inline.map(item=>item.path),documents.map(item=>item.path));
    documents.forEach((item,index)=>{if(item.label)assert.ok(results.inline[index].caption.includes(item.label));});
    assert.equal(results.opened,0);assert.equal(results.saved,0);
    for(const result of results.results){
      assert.equal(result.rendered.length,5);
      result.rendered.forEach((card,index)=>{assert.equal(card.name,documents[index].name);assert.equal(card.path,documents[index].path);assert.deepEqual(card.buttons,['Anteprima','Apri','Salva']);assert.equal(card.overflow,false);});
      assert.deepEqual(result.pending,{disabled:true,count:1,afterExtraClicks:1});assert.deepEqual(result.succeeded,{hidden:true,error:false,viewer:true});assert.deepEqual(result.failed,{text:'Impossibile visualizzare l’anteprima del file.',error:true});
      assert.deepEqual(result.calls,[documents[0].path,documents[0].path,documents[0].path,...documents.slice(1).map(item=>item.path)]);
      assert.equal(result.withoutCapability.length,5);for(const card of result.withoutCapability)assert.deepEqual(card,{preview:0,actions:['open','save']});assert.equal(result.unsupportedType,0);
    }
  });

  await test('three followups append editable Chat drafts without sending and copy workflow prompts without changing Chat',async()=>{
    const suggestions=[
      {label:'Aggiungi sconti',prompt:'Aggiungi una colonna sconto al foglio Excel e aggiorna i ricavi.'},
      {label:'Crea un grafico',prompt:'Crea un grafico dei ricavi per categoria.'},
      {label:'Controlla i totali',prompt:'Controlla le formule e i totali del foglio Excel.'},
    ];
    const source=suggestions.map(item=>`:codex-followup[${item.label}]{prompt=${JSON.stringify(item.prompt)}}`).join('\n\n');
    const result=await page(`(async()=>{
      const suggestions=${JSON.stringify(suggestions)};fixture.click('#chat-new');fixture.input('La mia bozza da preservare.');
      const holder=document.createElement('div');holder.className='chat-bubble-assistant markdown-body';holder.id='output-followup-ui-fixture';holder.style.maxWidth='280px';holder.innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)});document.getElementById('chat-thread').append(holder);
      const input=document.getElementById('chat-input'),heightBefore=input.getBoundingClientRect().height,beforeCalls=fixture.data.calls.length,beforeQueue=fixture.queued();let inputs=0;const onInput=()=>inputs++;input.addEventListener('input',onInput);
      const buttons=[...holder.querySelectorAll('button.markdown-followup')];const labels=buttons.map(button=>button.textContent.trim());
      for(const button of buttons){button.click();await fixture.settle()}
      const chat={labels,value:input.value,focused:document.activeElement===input,caret:[input.selectionStart,input.selectionEnd],inputs,heightBefore,heightAfter:input.getBoundingClientRect().height,calls:fixture.data.calls.length-beforeCalls,queue:fixture.queued(),overflow:holder.scrollWidth>holder.clientWidth+1};
      input.removeEventListener('input',onInput);
      const workflow=document.getElementById('execution-output');workflow.innerHTML=YAAMLlmOutput.formatHtml(${JSON.stringify(source)});const dialog=document.getElementById('execution-dialog');dialog.showModal();await fixture.settle();
      const copiedBefore=fixture.data.codesCopied.length,draftBefore=input.value,configBefore=document.getElementById('agent-preamble').value;let navigation=0;const nav=()=>navigation++;document.getElementById('nav-chat').addEventListener('click',nav);
      const workflowButton=workflow.querySelector('button.markdown-followup'),tooltip=workflowButton.title||workflowButton.dataset.tip||'';workflowButton.click();await fixture.until(()=>fixture.data.codesCopied.length===copiedBefore+1);
      const workflowState={copied:fixture.data.codesCopied.at(-1),tooltip,status:workflow.querySelector('.markdown-output-action-status').textContent,dialogOpen:dialog.open,draftUnchanged:input.value===draftBefore,configUnchanged:document.getElementById('agent-preamble').value===configBefore,navigation,calls:fixture.data.calls.length-beforeCalls};
      document.getElementById('nav-chat').removeEventListener('click',nav);dialog.close();workflow.replaceChildren();holder.remove();fixture.click('#chat-new');await fixture.settle();
      return {chat,workflow:workflowState,beforeQueue};
    })()`);
    const expected='La mia bozza da preservare.\n\n'+suggestions.map(item=>item.prompt).join('\n\n');
    assert.deepEqual(result.chat.labels,suggestions.map(item=>item.label));assert.equal(result.chat.value,expected);assert.equal(result.chat.focused,true);assert.deepEqual(result.chat.caret,[expected.length,expected.length]);assert.equal(result.chat.inputs,3);assert.ok(result.chat.heightAfter>result.chat.heightBefore);assert.equal(result.chat.calls,0);assert.deepEqual(result.chat.queue,result.beforeQueue);assert.equal(result.chat.overflow,false);
    assert.deepEqual(result.workflow,{copied:suggestions[0].prompt,tooltip:'Copia prompt',status:'Copiato!',dialogOpen:true,draftUnchanged:true,configUnchanged:true,navigation:0,calls:0});
  });

  await test('right-clicking a chat image offers localized Save in a bounded existing-style menu', async () => {
    const result = await page(`(async () => {
      const holder = document.createElement('div');
      holder.id = 'chat-media-test-image'; holder.className = 'chat-bubble-assistant markdown-body';
      holder.innerHTML = renderMarkdown('![Delfino](${pixelImage})');
      document.getElementById('chat-thread').append(holder);
      const image = holder.querySelector('img');
      image.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: innerWidth - 2, clientY: innerHeight - 2 }));
      const menu = document.getElementById('chat-media-menu');
      const rect = menu.getBoundingClientRect();
      const result = { labels: [...menu.querySelectorAll('button')].map(button => button.textContent), hidden: menu.classList.contains('hidden'), existingStyle: menu.classList.contains('workflow-menu'),
        bounded: rect.left >= 8 && rect.top >= 8 && rect.right <= innerWidth - 7 && rect.bottom <= innerHeight - 7,
        icon: getComputedStyle(menu.querySelector('span')).maskImage };
      menu.querySelector('button').click();
      await fixture.until(() => fixture.data.imagesSaved.length === 1);
      result.saved = fixture.data.imagesSaved[0]; result.closed = menu.classList.contains('hidden');
      image.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true,cancelable:true,clientX:400,clientY:300 }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowDown',bubbles:true,cancelable:true }));
      result.focused = document.activeElement.textContent;
      document.activeElement.click();
      await fixture.until(() => fixture.data.imagesCopied.length === 1);
      result.copied = fixture.data.imagesCopied[0];
      holder.remove(); return result;
    })()`);
    assert.deepEqual(result.labels, ['Salva', 'Copia immagine']); assert.equal(result.hidden, false); assert.equal(result.existingStyle, true);
    assert.equal(result.bounded, true); assert.match(result.icon, /save\.png/); assert.equal(result.closed, true);
    assert.deepEqual(result.saved, { src: pixelImage, name: 'Delfino' });
    assert.equal(result.focused, 'Copia immagine'); assert.deepEqual(result.copied, { src: pixelImage, name: 'Delfino' });
  });

  await test('right-clicking a generated image with a disk path offers localized Show in explorer', async () => {
    const filePath = '/Users/me/.grok/sessions/x/images/1.png';
    const result = await page(`(async () => {
      const holder = document.createElement('div');
      holder.id = 'chat-media-test-show'; holder.className = 'chat-bubble-assistant markdown-body';
      holder.innerHTML = renderMarkdown(${JSON.stringify(`![Delfino](${pixelImage} "${filePath}")`)});
      document.getElementById('chat-thread').append(holder);
      const image = holder.querySelector('img');
      image.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 300 }));
      const menu = document.getElementById('chat-media-menu');
      const show = menu.querySelector('[data-chat-media-action="show"]');
      const result = {
        labels: [...menu.querySelectorAll('button')].map(button => button.textContent),
        file: image.getAttribute('data-YAAM-file'),
        icon: show ? getComputedStyle(show.querySelector('span')).maskImage : '',
        role: show?.getAttribute('role'),
      };
      show.click();
      await fixture.until(() => fixture.data.imagesShown.length === 1);
      result.shown = fixture.data.imagesShown[0];
      result.closed = menu.classList.contains('hidden');
      holder.remove(); return result;
    })()`);
    assert.deepEqual(result.labels, ['Salva', 'Copia immagine', 'Mostra in Esplora file']);
    assert.equal(result.file, filePath);
    assert.match(result.icon, /folder-open\.png/);
    assert.equal(result.role, 'menuitem');
    assert.deepEqual(result.shown, { path: filePath });
    assert.equal(result.closed, true);
  });

  await test('right-clicking rendered LaTeX copies its exact source and Escape dismisses the menu', async () => {
    const source = String.raw`\frac{x_1}{y^2} + \alpha`;
    const result = await page(`(async () => {
      const holder = document.createElement('div');
      holder.id = 'chat-media-test-math'; holder.className = 'chat-bubble-assistant markdown-body';
      holder.innerHTML = renderMarkdown(${JSON.stringify(`$${source}$`)});
      document.getElementById('chat-thread').append(holder);
      const formula = holder.querySelector('.katex .mord');
      const open = () => formula.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 300 }));
      open();
      const menu = document.getElementById('chat-media-menu');
      const result = { label: menu.textContent, source: holder.querySelector('.markdown-math').dataset.latex };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      result.escaped = menu.classList.contains('hidden');
      open(); menu.querySelector('button').click();
      await fixture.until(() => fixture.data.latexCopied.length === 1);
      result.copied = fixture.data.latexCopied[0];
      open(); document.getElementById('chat-input').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      result.outside = menu.classList.contains('hidden');
      holder.remove(); return result;
    })()`);
    assert.equal(result.label, 'Copia LaTeX'); assert.equal(result.source, source); assert.equal(result.copied, source);
    assert.equal(result.escaped, true); assert.equal(result.outside, true);
  });

  await test('sending starts one request, streams Markdown and changes Send to Stop', async () => {
    const result = await page(`(async () => {
      fixture.data.kb = [{ kind: 'file', name: 'memory.md', path: 'memory.md' }];
      fixture.click('#chat-attach'); fixture.click('#chat-kb-add'); await fixture.settle();
      fixture.input('Mi chiamo Luca'); await fixture.settle(); fixture.click('#chat-send');
      await fixture.until(() => fixture.data.calls.length === 1);
      const initialLoader = document.querySelector('.chat-thinking');
      const initialSpinner = initialLoader?.querySelector('.chat-thinking-spinner');
      const beforeChunks = { count: document.querySelectorAll('.chat-thinking').length, text: initialLoader?.textContent, role: initialLoader?.getAttribute('role') };
      fixture.emit(0, '<<<YAAM_THINK>>>\\nWorking\\n<<<END_YAAM_THINK>>>\\n**Ciao Luca**');
      await fixture.settle();
      const sameAfterFirst = initialLoader === document.querySelector('.chat-thinking');
      fixture.emit(0, '\\n\\nLa risposta continua.');
      await fixture.settle();
      const sameAfterSecond = initialLoader === document.querySelector('.chat-thinking') && initialSpinner === document.querySelector('.chat-thinking-spinner');
      fixture.emit(0, '\\n\\n![Generated pixel](${pixelImage})\\n\\nImmagine generata.');
      await fixture.until(() => { const image = document.querySelector('.chat-bubble-assistant img'); return image?.complete && image.naturalWidth > 0; });
      const image = document.querySelector('.chat-bubble-assistant img');
      const bubble = document.querySelector('.chat-bubble-assistant');
      const loader = document.querySelector('.chat-thinking');
      return { calls: fixture.data.calls.length, stop: document.getElementById('chat-send').classList.contains('is-stop'), label: document.getElementById('chat-send').getAttribute('aria-label'), bold: bubble.querySelector('strong')?.textContent, attachments: fixture.data.calls[0].prompt,
        beforeChunks, sameAfterFirst, sameAfterSecond, sameAfterFinalText: loader === initialLoader, countAfterFinalText: document.querySelectorAll('.chat-thinking').length,
        belowBubble: loader.previousElementSibling === bubble && loader.getBoundingClientRect().top >= bubble.getBoundingClientRect().bottom,
        animated: getComputedStyle(initialSpinner).animationName === 'chat-thinking-spin', image: { complete: image.complete, width: image.naturalWidth, height: image.naturalHeight } };
    })()`);
    assert.equal(result.calls, 1); assert.equal(result.stop, true); assert.equal(result.label, 'Stop'); assert.equal(result.bold, 'Ciao Luca');
    assert.match(result.attachments, /\/offline\/notes.txt/); assert.match(result.attachments, /memory.md/);
    assert.deepEqual(result.beforeChunks, { count: 1, text: 'Sto pensando...', role: 'status' });
    assert.equal(result.sameAfterFirst, true); assert.equal(result.sameAfterSecond, true); assert.equal(result.sameAfterFinalText, true);
    assert.equal(result.countAfterFinalText, 1); assert.equal(result.belowBubble, true); assert.equal(result.animated, true);
    assert.deepEqual(result.image, { complete: true, width: 1, height: 1 });
    fs.writeFileSync(thinkingScreenshotPath, (await win.webContents.capturePage()).toPNG());
    process.stdout.write(`SCREENSHOT ${thinkingScreenshotPath}\n`);
  });

  await test('Enter queues; queued messages can be edited, saved and deleted', async () => {
    const result = await page(`(async () => {
      fixture.enter('Second message'); fixture.enter('Delete this'); fixture.enter('Send urgently');
      await fixture.settle();
      const before = fixture.queued();
      fixture.queueAction('Second message', 'edit');
      const editing = document.getElementById('chat-input').value;
      fixture.enter('Second message edited');
      fixture.queueAction('Delete this', 'delete');
      await fixture.settle();
      return { before, editing, after: fixture.queued(), calls: fixture.data.calls.length };
    })()`);
    assert.deepEqual(result.before, ['Second message', 'Delete this', 'Send urgently']);
    assert.equal(result.editing, 'Second message'); assert.deepEqual(result.after, ['Second message edited', 'Send urgently']); assert.equal(result.calls, 1);
  });

  await test('Send now delivers only the selected queued input inside the active request', async () => {
    const result = await page(`(async () => {
      const disabled = document.querySelector('.chat-queue-icon--send').parentElement.disabled;
      const queued = fixture.queued();
      fixture.queueAction('Send urgently','send');
      await fixture.until(()=>!fixture.queued().includes('Send urgently'));
      return {disabled,queued,calls:fixture.data.calls.length,followups:fixture.data.followups.length};
    })()`);
    assert.deepEqual(result,{disabled:false,queued:['Second message edited','Send urgently'],calls:1,followups:1});
  });

  await test('finished request drains queue automatically and Stop pauses remaining items', async () => {
    const result = await page(`(async () => {
      fixture.finish(0, 'Urgent answer'); await fixture.until(() => fixture.data.calls.length === 2);
      fixture.enter('After stop'); fixture.click('#chat-send');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      return { call: fixture.data.calls[1], queued: fixture.queued(), paused: document.getElementById('chat-queue-pause').getAttribute('aria-pressed')==='true', aborts: fixture.data.aborts.length, loaders: document.querySelectorAll('.chat-thinking').length };
    })()`);
    assert.match(result.call.prompt, /Second message edited/); assert.match(result.call.prompt, /Urgent answer/);
    assert.deepEqual(result.queued, ['After stop']); assert.equal(result.paused, true); assert.equal(result.aborts, 1);
    assert.equal(result.loaders, 0);
  });

  await test('switching chats preserves response ownership and isolates previous conversation context', async () => {
    const result = await page(`(async () => {
      fixture.click('#chat-queue-pause'); await fixture.until(() => fixture.data.calls.length === 3);
      const oldId = document.querySelector('.chat-history-item.is-current').dataset.chatId;
      const activeLoaders = document.querySelectorAll('.chat-thinking').length;
      fixture.click('#chat-new'); await fixture.settle();
      const hiddenLoaders = document.querySelectorAll('.chat-thinking').length;
      document.querySelector('[data-chat-id="' + oldId + '"] .chat-history-open').click(); await fixture.settle();
      const restoredLoaders = document.querySelectorAll('.chat-thinking').length;
      const restoredOwnLoader = document.querySelector('.chat-msg--assistant:last-child .chat-thinking') != null;
      fixture.click('#chat-new'); fixture.enter('A new conversation');
      await fixture.until(() => fixture.data.calls.length === 4);
      const concurrent = fixture.data.chats[oldId].messages.at(-1).status === 'running';
      fixture.emit(2, 'Response only for Luca'); fixture.finish(2, 'Response only for Luca');
      await fixture.settle();
      const visible = document.getElementById('chat-thread').textContent;
      const prompt = fixture.data.calls[3].prompt;
      const newLoaders = document.querySelectorAll('.chat-thinking').length;
      fixture.finish(3, 'Hello new conversation');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const finishedLoaders = document.querySelectorAll('.chat-thinking').length;
      document.querySelector('[data-chat-id="' + oldId + '"] .chat-history-open').click();
      await fixture.settle();
      return { visible, prompt, concurrent, oldVisible: document.getElementById('chat-thread').textContent, oldId,
        activeLoaders, hiddenLoaders, restoredLoaders, restoredOwnLoader, newLoaders, finishedLoaders, oldFinishedLoaders: document.querySelectorAll('.chat-thinking').length };
    })()`);
    assert.doesNotMatch(result.visible, /Response only for Luca|Mi chiamo Luca/); assert.doesNotMatch(result.prompt, /Mi chiamo Luca|Urgent answer|notes.txt/);
    assert.equal(result.concurrent, true);
    assert.match(result.oldVisible, /Response only for Luca/); assert.doesNotMatch(result.oldVisible, /A new conversation/);
    assert.equal(result.activeLoaders, 1); assert.equal(result.hiddenLoaders, 0); assert.equal(result.restoredLoaders, 1); assert.equal(result.restoredOwnLoader, true);
    assert.equal(result.newLoaders, 1); assert.equal(result.finishedLoaders, 0); assert.equal(result.oldFinishedLoaders, 0);
  });

  // This legacy layout setup depends on the complete preceding test sequence.
  if (!testFilter) await page(`(async () => {
    fixture.data.kb = Array.from({ length: 16 }, (_, i) => ({ kind: 'file', name: 'Knowledge reference with a long filename ' + (i + 1) + '.md', path: 'docs/reference-' + i + '.md' }));
    fixture.click('#chat-kb-add'); fixture.enter('Review the attached knowledge base');
    await fixture.until(() => fixture.data.calls.length === 5);
    fixture.emit(4, '### Shared renderer\\n\\nA reply with **Markdown**, code and a table.\\n\\n| Tool | State |\\n| --- | --- |\\n| MCP search | Complete |');
    for (let i = 1; i <= 5; i++) fixture.enter('Queued follow-up ' + i + ': compare all the knowledge base references');
    fixture.input('A multiline draft\\nwith several lines\\nkept in the composer\\nwhile the answer streams\\nand messages wait in the queue.');
    await fixture.settle();
  })()`);

  for (const [width, height, narrow] of [[1100, 720, false], [1000, 600, true], [1000, 560, true]]) {
    await test(`layout fits ${width}x${height}${narrow ? ' with a 352px main panel' : ''}, KB and queue`, async () => {
      win.setContentSize(width, height);
      const metrics = await page(`(async () => {
        document.documentElement.style.setProperty('--project-sidebar-width', '${narrow ? 1000 : 240}px');
        document.documentElement.style.setProperty('--chat-history-width', '${narrow ? 1000 : 256}px');
        await new Promise(resolve => setTimeout(resolve, 220));
        await fixture.settle();
        const rect = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { x:r.x, y:r.y, right:r.right, bottom:r.bottom, width:r.width, height:r.height }; };
        const view = rect('#chat-view');
        const overflow = [...document.querySelectorAll('#chat-view *')].map(element => ({ element: element.id || element.className, right:element.getBoundingClientRect().right })).filter(item => item.right > view.right + 1).slice(0, 12);
        const tooltip = getComputedStyle(document.getElementById('chat-kb-add'), '::before');
        return { width:innerWidth,height:innerHeight, view, composer:rect('.chat-composer'), queue:rect('#chat-queue'), box:rect('.chat-composer-box'), input:rect('#chat-input'), send:rect('#chat-send'), enqueue:rect('#chat-enqueue'), provider:rect('#chat-provider-button'), permission:rect('#chat-permission-button'), kb:rect('#chat-kb-list'), queueList:rect('#chat-queue-list'), queueHeading:rect('.chat-queue-heading'), thread:rect('#chat-thread'), scroll:document.querySelector('#chat-view').scrollWidth, overflow, tooltip:{width:tooltip.width,opacity:tooltip.opacity,visibility:tooltip.visibility,display:tooltip.display,left:tooltip.left,right:tooltip.right,transform:tooltip.transform}, kbCount:document.querySelectorAll('.chat-kb-item').length, queued:fixture.queued().length };
      })()`);
      process.stdout.write(`LAYOUT ${JSON.stringify(metrics)}\n`);
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-chat-ui-${width}x${height}.png`), (await win.webContents.capturePage()).toPNG());
      assert.equal(metrics.kbCount, 16); assert.equal(metrics.queued, 5);
      if (narrow) assert.ok(Math.abs(metrics.view.width - 352) <= 1, `main width ${metrics.view.width}`);
      for (const name of ['composer','queue','box','input','send','enqueue','provider','permission','kb']) {
        const r = metrics[name];
        assert.ok(r.x >= metrics.view.x - 1 && r.right <= metrics.view.right + 1, `${name} exceeds horizontal bounds`);
        assert.ok(r.y >= -1 && r.bottom <= height + 1, `${name} exceeds vertical bounds: ${JSON.stringify(r)}`);
      }
      assert.ok(metrics.thread.height >= 80, `chat thread too short: ${metrics.thread.height}`);
      assert.ok(metrics.queue.bottom <= metrics.box.y + 1, 'queue overlaps composer box');
      assert.ok(metrics.queue.height >= metrics.queueHeading.height + 24, `queued message actions have no visible space: queue=${metrics.queue.height}`);
      assert.ok(metrics.input.bottom <= metrics.provider.y + 1, 'textarea overlaps provider control');
      assert.ok(metrics.scroll <= metrics.view.width + 1, 'main panel overflows horizontally');
    });
  }
  await test('collapsed history offers one control that reopens the sidebar', async () => {
    const result = await page(`(async () => {
      document.getElementById('chat-history').classList.add('is-collapsed'); await fixture.settle();
      const visible = [...document.querySelectorAll('#chat-history button')].filter(button => button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().height > 0);
      fixture.click('#chat-history-expand'); await fixture.settle();
      return { count:visible.length, expanded:!document.getElementById('chat-history').classList.contains('is-collapsed') };
    })()`);
    assert.equal(result.count, 1); assert.equal(result.expanded, true);
  });
  await test('failed replies remove the translated loading indicator and retain the error message', async () => {
    const result = await page(`(async () => {
      for (const text of fixture.queued()) fixture.queueAction(text, 'delete');
      fixture.click('#chat-send');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      fixture.click('#chat-new'); fixture.enter('Simulate a provider failure');
      await fixture.until(() => fixture.data.calls.length === 6);
      const before = document.querySelectorAll('.chat-thinking').length;
      fixture.emit(5, 'Partial answer'); await fixture.settle();
      fixture.finish(5, 'Partial answer', { ok: false, errorKey: 'Execution failed.', stderr:'Error: provider disconnected <img src=x onerror=alert(1)>' });
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const error = document.querySelector('.chat-error');
      return { before, after: document.querySelectorAll('.chat-thinking').length, text: document.getElementById('chat-thread').textContent,
        alert:error?.getAttribute('role'),separate:!error?.closest('.chat-msg'),detail:error?.textContent,
        unsafeHtml:error?.querySelector('img') != null,answer:document.querySelector('.chat-bubble-assistant')?.textContent,
        nextPrompt:window.YAAMChatContext.buildPrompt(fixture.data.saved.at(-1).messages,{text:'Next'}) };
    })()`);
    assert.equal(result.before, 1); assert.equal(result.after, 0);
    assert.match(result.text, /Partial answer/); assert.match(result.text, /Execution failed\./);
    assert.equal(result.alert, 'alert'); assert.equal(result.separate,true); assert.equal(result.unsafeHtml,false);
    assert.equal(result.answer,'Partial answer'); assert.match(result.detail,/provider disconnected <img/);
    assert.match(result.nextPrompt,/Partial answer/); assert.doesNotMatch(result.nextPrompt,/provider disconnected|onerror=/);
  });
  await test('a failed Stop diagnostic is shown once on the cancelled message', async () => {
    const detail = 'Could not verify chat process termination (ETIMEDOUT: Process inspection timed out.). Last observed running PIDs: 64063.';
    const result = await page(`(async () => {
      const detail = ${JSON.stringify(detail)};
      const seed = {id:'chat-stop-dup',title:'Rivetto',provider:'claude',model:'fable',effort:'max',messages:[
        {role:'user',content:'Stop this'},
        {role:'assistant',content:'',status:'cancelled',error:{key:'Execution failed.',detail}},
      ]};
      fixture.data.chats[seed.id] = JSON.parse(JSON.stringify(seed));
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="chat-stop-dup"] .chat-history-open'));
      fixture.click('[data-chat-id="chat-stop-dup"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === 'chat-stop-dup' && document.querySelector('.chat-error'));
      const before = document.querySelectorAll('.chat-error').length;
      window.YAAMChat.showError(detail, '', window.YAAMChat.chat);
      await fixture.settle();
      const boxes = [...document.querySelectorAll('.chat-error')];
      return {
        before,
        boxes: boxes.length,
        copies: document.getElementById('chat-thread').textContent.split(detail).length - 1,
        status: document.querySelector('.chat-message-status')?.textContent,
      };
    })()`);
    assert.equal(result.before, 1);
    assert.equal(result.boxes, 1);
    assert.equal(result.copies, 1);
    assert.match(result.status, /Stopped|Interrotto/);
  });

  await test('failed chats show the diagnostic once and a red history indicator', async () => {
    const result = await page(`(async () => {
      const oauth = 'Failed to authenticate: OAuth session expired and could not be refreshed';
      const rowOf = id => document.querySelector('[data-chat-id="' + id + '"]');
      const seed = {id:'chat-oauth-error',title:'Claude oauth',provider:'openai',model:'gpt-5.4',effort:'medium',messages:[
        {role:'user',content:'Crea un subagente'},
        {role:'assistant',content:oauth+'\\n'+oauth,answerText:oauth,status:'error',error:{key:'Execution failed.',detail:oauth}},
      ]};
      const other = {id:'chat-closed-error',title:'Closed failure',provider:'openai',model:'gpt-5.4',effort:'medium',messages:[
        {role:'user',content:'Hello'},
        {role:'assistant',content:'boom',status:'error',error:{key:'Execution failed.',detail:'boom'}},
      ]};
      fixture.data.chats[seed.id] = JSON.parse(JSON.stringify(seed));
      fixture.data.chats[other.id] = JSON.parse(JSON.stringify(other));
      window.YAAMChat.show();
      await fixture.until(() => rowOf(seed.id)?.querySelector('.chat-history-open'));
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === seed.id && rowOf(seed.id)?.classList.contains('is-error'));
      const thread = document.getElementById('chat-thread').textContent;
      const details = [...document.querySelectorAll('.chat-error-details')].map(node => node.textContent);
      const swatch = document.createElement('span');
      swatch.style.background = 'var(--color-error)';
      document.body.append(swatch);
      const expected = getComputedStyle(swatch).backgroundColor;
      swatch.remove();
      const historical = {
        copies: thread.split(oauth).length - 1, details, bubbles: document.querySelectorAll('.chat-msg--assistant').length,
        errorClass: rowOf(seed.id).classList.contains('is-error'), runningClass: rowOf(seed.id).classList.contains('is-running'),
        display: getComputedStyle(rowOf(seed.id).querySelector('.chat-history-running')).display,
        color: getComputedStyle(rowOf(seed.id).querySelector('.chat-history-running')).backgroundColor, expected,
        otherError: rowOf(other.id).classList.contains('is-error'),
        otherDisplay: getComputedStyle(rowOf(other.id).querySelector('.chat-history-running')).display,
      };
      const liveIndex = fixture.data.calls.length;
      fixture.enter('Retry after oauth');
      await fixture.until(() => fixture.data.calls.length === liveIndex + 1 && rowOf(seed.id)?.classList.contains('is-running'));
      const running = {error:rowOf(seed.id).classList.contains('is-error'),running:rowOf(seed.id).classList.contains('is-running')};
      fixture.finish(liveIndex, oauth+'\\n'+oauth, {ok:false,errorKey:'Execution failed.',output:oauth,detail:oauth,stderr:oauth});
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop') && rowOf(seed.id)?.classList.contains('is-error'));
      const last = fixture.data.chats[seed.id].messages.at(-1);
      return {
        ...historical, running, afterCopies: document.getElementById('chat-thread').textContent.split(oauth).length - 1,
        savedAnswer: last.answerText, savedContent: last.content, savedDetail: last.error?.detail,
        afterError: rowOf(seed.id).classList.contains('is-error'), afterRunning: rowOf(seed.id).classList.contains('is-running'),
      };
    })()`);
    assert.equal(result.copies, 1); assert.deepEqual(result.details, ['Failed to authenticate: OAuth session expired and could not be refreshed']);
    assert.equal(result.bubbles, 0); assert.equal(result.errorClass, true); assert.equal(result.runningClass, false);
    assert.notEqual(result.display, 'none'); assert.equal(result.color, result.expected);
    assert.equal(result.otherError, true); assert.notEqual(result.otherDisplay, 'none');
    assert.deepEqual(result.running, {error:false, running:true});
    assert.equal(result.afterCopies, 2); assert.equal(result.afterError, true); assert.equal(result.afterRunning, false);
    assert.equal(result.savedAnswer, undefined); assert.equal(result.savedContent, 'Failed to authenticate: OAuth session expired and could not be refreshed');
    assert.equal(result.savedDetail, 'Failed to authenticate: OAuth session expired and could not be refreshed');
  });
  await test('a failed turn keeps its activity in the answer and only the diagnostic in the error box', async () => {
    const result = await page(`(async () => {
      const oauth = 'Failed to authenticate: OAuth session expired and could not be refreshed';
      const fence = String.fromCharCode(96).repeat(3);
      const transcript = ['Verifico i file della cartella.', '', '<<<YAAM_TOOL:Bash>>>', fence, '{"command": "ls"}', fence,
        '<<<END_YAAM_TOOL>>>', '', '<<<YAAM_TOOL:Result · Bash>>>', fence, 'README.md', fence, '<<<END_YAAM_TOOL>>>', '',
        oauth].join('\\n');
      const seed = {id:'chat-failed-activity',title:'Failed activity',provider:'claude',model:'opus',effort:'max',messages:[
        {role:'user',content:'Controlla i file'},
        {role:'assistant',content:transcript,answerText:'Verifico i file della cartella.\\n\\n'+oauth,status:'error',
         error:{key:'Execution failed.',detail:oauth}},
      ]};
      fixture.data.chats[seed.id] = JSON.parse(JSON.stringify(seed));
      window.YAAMChat.show();
      const rowOf = id => document.querySelector('[data-chat-id="' + id + '"]');
      await fixture.until(() => rowOf(seed.id)?.querySelector('.chat-history-open'));
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === seed.id
        && document.querySelector('.chat-error-details'));
      const thread = document.getElementById('chat-thread');
      return {details:[...thread.querySelectorAll('.chat-error-details')].map(node => node.textContent),
        raw:thread.textContent.includes('YAAM_TOOL'), answer:thread.textContent.includes('Verifico i file della cartella.'),
        tool:thread.textContent.includes('Bash'), bubbles:thread.querySelectorAll('.chat-msg--assistant').length};
    })()`);
    assert.deepEqual(result.details, ['Failed to authenticate: OAuth session expired and could not be refreshed']);
    assert.equal(result.raw, false, 'the transcript markers never reach the page');
    assert.equal(result.answer, true); assert.equal(result.tool, true); assert.equal(result.bubbles, 1);
  });
  await test('context counters update live, stay isolated, persist and compact without deleting history', async () => {
    win.setContentSize(1100, 720);
    const result = await page(`(async () => {
      document.documentElement.style.setProperty('--project-sidebar-width', '240px');
      document.documentElement.style.setProperty('--chat-history-width', '256px');
      const seed = { id:'chat-compact-test', title:'Context fixture', provider:'openai', model:'gpt-5.4', effort:'medium', kb:[], messages:[
        {role:'user',content:'Project goal: keep the blue design. ' + 'Old background details. '.repeat(250)},
        {role:'assistant',content:'Agreed; source image is /offline/design.png. ' + 'Repeated analysis. '.repeat(250),answerText:'Agreed; source image is /offline/design.png. ' + 'Repeated analysis. '.repeat(250),status:'complete',context:{used:128000,total:256000,usedKnown:true,totalEstimated:false,provider:'openai',model:'gpt-5.4'}},
      ] };
      fixture.data.chats[seed.id] = JSON.parse(JSON.stringify(seed));
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + seed.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === seed.id);
      const beforeCount = document.getElementById('chat-context-count').textContent;
      const beforeRing = document.getElementById('chat-context-usage').style.getPropertyValue('--context-fill');
      const beforeTone = document.getElementById('chat-context-usage').dataset.contextTone;
      const index = fixture.data.calls.length;
      fixture.input('Keep my draft'); fixture.click('#chat-YAAM-compact');
      await fixture.until(() => fixture.data.calls.length === index + 1);
      const draft = document.getElementById('chat-input').value;
      const stop = document.getElementById('chat-send').classList.contains('is-stop');
      const disabled = document.getElementById('chat-YAAM-compact').disabled;
      fixture.context(index, {used:130000,total:256000});
      fixture.click('#chat-new'); await fixture.settle();
      const otherChatCount = document.getElementById('chat-context-count').textContent;
      fixture.context(index, {used:140000,total:256000});
      const isolatedCount = document.getElementById('chat-context-count').textContent;
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open'); await fixture.settle();
      fixture.enter('Continue with the blue design');
      const queued = fixture.queued();
      fixture.finish(index, 'Keep the blue design. Original source image: /offline/design.png.');
      await fixture.until(() => fixture.data.calls.length === index + 2);
      const nextPrompt = fixture.data.calls[index + 1].prompt;
      const pendingCount = document.getElementById('chat-context-count').textContent;
      const pendingTone = document.getElementById('chat-context-usage').dataset.contextTone;
      fixture.context(index + 1, {used:820,total:256000,totalEstimated:false});
      const liveCount = document.getElementById('chat-context-count').textContent;
      const liveRing = document.getElementById('chat-context-usage').style.getPropertyValue('--context-fill');
      const liveTone = document.getElementById('chat-context-usage').dataset.contextTone;
      fixture.finish(index + 1, 'Continuing the agreed design.', {context:{used:900,total:256000,usedKnown:true,totalEstimated:false}});
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const saved = JSON.parse(JSON.stringify(fixture.data.chats[seed.id]));
      const visible = document.getElementById('chat-thread').textContent;
      return {beforeCount,beforeRing,beforeTone,draft,stop,disabled,otherChatCount,isolatedCount,queued,nextPrompt,pendingCount,pendingTone,liveCount,liveRing,liveTone,saved,original:seed.messages,visible,index};
    })()`);
    assert.equal(result.beforeCount, '128k / 256k'); assert.equal(result.beforeRing, '50%'); assert.equal(result.beforeTone, 'warn');
    assert.equal(result.draft, 'Keep my draft'); assert.equal(result.stop, true); assert.equal(result.disabled, true);
    assert.equal(result.otherChatCount, '— / —'); assert.equal(result.isolatedCount, result.otherChatCount);
    assert.deepEqual(result.queued, ['Continue with the blue design']);
    assert.match(result.nextPrompt, /Earlier conversation summary/); assert.match(result.nextPrompt, /YAAM-data\/chats\/chat-compact-test\/chat-compact-test\.json/);
    assert.match(result.nextPrompt, /\/offline\/design.png/); assert.match(result.nextPrompt, /Continue with the blue design/);
    assert.doesNotMatch(result.nextPrompt, /Old background details|Repeated analysis/);
    // The committed summary replaces the provider's context, so the reading
    // taken before it is stale until the CLI reports again.
    assert.equal(result.pendingCount, '— / 256k'); assert.notEqual(result.pendingCount, result.beforeCount);
    assert.equal(result.pendingTone, undefined); assert.equal(result.liveCount, '820 / 256k');
    assert.equal(result.liveTone, 'ok'); assert.equal(result.liveRing, `${(820 / 256000) * 100}%`);
    assert.deepEqual(result.saved.messages.slice(0, 2), result.original);
    assert.equal(result.saved.compaction.through, 2); assert.equal(result.saved.messages.length, 4);
    assert.equal(result.saved.messages[3].context.used, 900);
    assert.match(result.visible, /Old background details/);
  });

  await test('stopping compaction keeps the existing summary, usage and original messages', async () => {
    const result = await page(`(async () => {
      const before = JSON.parse(JSON.stringify(fixture.data.chats['chat-compact-test']));
      const index = fixture.data.calls.length;
      fixture.click('#chat-YAAM-compact');
      await fixture.until(() => fixture.data.calls.length === index + 1);
      fixture.emit(index, 'Incomplete replacement summary');
      fixture.click('#chat-send');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      return {before,after:fixture.data.chats['chat-compact-test'],count:document.getElementById('chat-context-count').textContent,enabled:!document.getElementById('chat-YAAM-compact').disabled};
    })()`);
    assert.deepEqual(result.after.messages, result.before.messages);assert.deepEqual(result.after.compaction,result.before.compaction);
    assert.equal(result.after.YAAMCompactions.at(-1).status,'cancelled');
    assert.equal(result.count, '900 / 256k'); assert.equal(result.enabled, true);
  });

  await test('historical errors use standalone alerts and missing CLI readings remain unknown', async () => {
    const result = await page(`(async () => {
      const errorText = 'Execution failed.\\n\\nError: turn/start failed: Input exceeds the maximum length of 1048576 characters. (code -32602), data: {"input_error_code":"input_too_large","max_chars":1048576,"actual_chars":3005833}';
      const seed = {id:'chat-legacy-error',title:'Legacy dolphin',provider:'openai',model:'gpt-5.4',effort:'medium',messages:[
        {role:'user',content:'Generate a dolphin'},
        {role:'assistant',content:'![Dolphin](data:image/png;base64,' + 'A'.repeat(40000) + ')',answerText:'![Dolphin](data:image/png;base64,' + 'A'.repeat(40000) + ')',status:'complete'},
        {role:'user',content:'Generate another dolphin'},
        {role:'assistant',content:errorText,answerText:'',status:'error'},
      ]};
      fixture.data.chats[seed.id] = JSON.parse(JSON.stringify(seed));
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + seed.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === seed.id);
      const alert = document.querySelector('.chat-error');
      // The reading position can finish saving before the first frame on a
      // busy machine. Only accept that write if the viewer recorded it.
      const { composerState, readingPosition, ...stored } = fixture.data.chats[seed.id];
      const knownPosition = JSON.stringify(readingPosition) === JSON.stringify(fixture.data.readingPositions[seed.id]);
      const count = document.getElementById('chat-context-count').textContent;
      const title = document.getElementById('chat-context-usage').getAttribute('aria-label');
      const result = {count,title,alert:alert?.textContent,standalone:alert?.parentElement.id === 'chat-thread',
        bubbles:document.querySelectorAll('.chat-msg--assistant').length,role:alert?.getAttribute('role'),
        details:alert?.querySelector('.chat-error-details').textContent,unchanged:knownPosition && JSON.stringify(seed) === JSON.stringify(stored)};
      const reported = JSON.parse(JSON.stringify(seed));
      reported.id = 'chat-reported-context';
      reported.messages.push({role:'assistant',status:'complete',content:'Latest answer',answerText:'Latest answer',context:{used:18395,total:256000,usedKnown:true,totalEstimated:true,provider:'openai',model:'gpt-5.4'}});
      fixture.data.chats[reported.id] = reported; window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + reported.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + reported.id + '"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === reported.id);
      result.reported = document.getElementById('chat-context-count').textContent;
      return result;
    })()`);
    assert.equal(result.count,'— / —'); assert.match(result.title,/Usage: unavailable|Uso: non disponibile/);
    assert.equal(result.standalone,true); assert.equal(result.bubbles,1); assert.equal(result.role,'alert');
    assert.match(result.alert,/input_too_large/); assert.equal(result.unchanged,true);
    assert.doesNotMatch(result.details,/^Execution failed/);
    assert.equal(result.reported,'18,4k / —');
  });

  await test('Markdown headings, footnotes and expandable sections work in messages and during streaming', async () => {
    const markdown = [
      '# Il diario del delfino curioso', '## Testo e formattazione', '### Una citazione',
      '#### Una piccola nota', '##### Un dettaglio', '###### Un ultimo pensiero', '',
      'Il delfino conosceva ogni angolo della baia.[^1]', '',
      '[^1]: O almeno così raccontava agli amici.', '',
      '<details>', '<summary>Scopri cosa contiene lo scrigno</summary>', '',
      'Un **biscotto** e un biglietto.', '', '</details>', '',
      '$$x^2 - 5x + 6 = 0$$', '',
      '```html', '<details><summary>Codice letterale</summary></details>', '```',
    ].join('\n');
    const result = await page(`(async () => {
      fixture.click('#chat-new');
      const index = fixture.data.calls.length;
      fixture.enter('Un esempio di Markdown');
      await fixture.until(() => fixture.data.calls.length === index + 1);
      fixture.emit(index, ${JSON.stringify(markdown)});
      await fixture.until(() => document.querySelector('.markdown-footnotes'));
      const bubble = document.querySelector('.chat-bubble-assistant');
      const sizes = [...bubble.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(node => parseFloat(getComputedStyle(node).fontSize));
      const details = bubble.querySelector('.markdown-details');
      const initialClosed = !details.open;
      details.querySelector('summary').click();
      await fixture.settle();
      const expanded = details.open && details.querySelector('strong').getBoundingClientRect().height > 0;
      const url = location.href;
      const link = bubble.querySelector('[data-markdown-footnote]');
      const target = document.getElementById(link.hash.slice(1));
      link.click();
      const footnoteFocused = document.activeElement === target;
      const back = target.querySelector('.markdown-footnote-backref');
      back.click();
      const returned = document.activeElement === document.getElementById(back.hash.slice(1));
      const localized = {notes:bubble.querySelector('.markdown-footnotes').getAttribute('aria-label'),back:back.getAttribute('aria-label')};
      fixture.emit(index, '\\n\\nLa storia continua.');
      await fixture.until(() => bubble.textContent.includes('La storia continua.'));
      const openAfterChunk = bubble.querySelector('.markdown-details').open;
      const math = bubble.querySelector('.katex') !== null;
      const literal = bubble.querySelector('pre').textContent;
      const duplicate = document.createElement('div'); duplicate.className = 'markdown-body';
      duplicate.innerHTML = renderMarkdown(${JSON.stringify(markdown)});
      document.getElementById('chat-thread').append(duplicate);
      const ids = [...document.querySelectorAll('[id^="YAAM-footnote-"]')].map(node => node.id);
      const uniqueIds = new Set(ids).size === ids.length;
      duplicate.remove();
      fixture.finish(index); await fixture.until(() => !document.querySelector('.chat-thinking'));
      return {sizes,initialClosed,expanded,footnoteFocused,returned,localized,urlUnchanged:location.href === url,openAfterChunk,math,literal,uniqueIds};
    })()`);
    assert.equal(result.sizes.length, 6);
    assert.ok(result.sizes.every((size, index, sizes) => index === 0 || size < sizes[index - 1]));
    for (const field of ['initialClosed','expanded','footnoteFocused','returned','urlUnchanged','openAfterChunk','math','uniqueIds']) assert.equal(result[field], true, field);
    assert.deepEqual(result.localized, {notes:'Note a piè di pagina',back:'Torna al riferimento'});
    assert.equal(result.literal, '<details><summary>Codice letterale</summary></details>');
  });

  await test('provider catalog races block incomplete sends, retain drafts and keep Stop available', async () => {
    const result = await page(`(async () => {
      fixture.catalogs = {
        openai:{ok:true,defaultModel:'gpt-a',models:[{id:'gpt-a',efforts:['low','high']},{id:'gpt-b',efforts:['high','xhigh']}],efforts:['low','high']},
        claude:{ok:true,defaultModel:'claude-a',models:[{id:'claude-a',efforts:['low','medium','high']},{id:'claude-b',efforts:['medium','max'],defaultEffort:'max'}],efforts:['low','medium','high']},
        grok:{ok:true,defaultModel:'grok-a',models:[{id:'grok-a',efforts:['low','high']},{id:'grok-plain',efforts:[]}],efforts:['low','high']},
        // Later tests (subagents per provider) also open Qwen and Antigravity chats.
        qwen:{ok:true,defaultModel:'qwen-a',models:[{id:'qwen-a',efforts:['low','medium','high']}],efforts:['low','medium','high']},
        antigravity:{ok:true,defaultModel:'gemini-a',models:[{id:'gemini-a',efforts:['low','medium','high']}],efforts:['low','medium','high']},
      };
      fixture.catalogRequests = [];
      window.YAAM.getSettingsSync = () => ({theme:'light',connectors:{openai:'connected',claude:'connected',grok:'connected'}});
      window.YAAM.listProviderModels = id => new Promise((resolve,reject) => fixture.catalogRequests.push({id,resolve,reject,done:false}));
      fixture.selectProvider = id => {
        if(document.getElementById('chat-provider-button').getAttribute('aria-expanded')!=='true')fixture.click('#chat-provider-button');
        const labels = {openai:'OpenAI',claude:'Claude',grok:'Grok'};
        [...document.querySelectorAll('.chat-provider-option')].find(button => button.textContent === labels[id]).click();
      };
      fixture.resolveCatalog = async id => {
        const request = fixture.catalogRequests.findLast(item => item.id === id && !item.done);
        if (!request) throw Error('No pending catalog for ' + id);
        request.done = true; request.resolve(fixture.catalogs[id]); await fixture.settle();
      };
      fixture.selectModel = value => {
        const select = document.getElementById('chat-model'); select.value = value; select.dispatchEvent(new Event('change',{bubbles:true}));
      };
      fixture.selectEffort = value => {
        const slider = document.getElementById('chat-effort'); slider.value = String(value); slider.dispatchEvent(new Event('input',{bubbles:true}));
      };
      const index = fixture.data.calls.length;
      fixture.input('Keep this draft'); fixture.selectProvider('claude');
      const blocked = document.getElementById('chat-send').disabled && document.getElementById('chat-YAAM-compact').disabled;
      fixture.enter('Keep this draft'); fixture.click('#chat-YAAM-compact');
      fixture.selectProvider('grok'); await fixture.resolveCatalog('claude');
      const staleIgnored = document.getElementById('chat-provider-label').textContent === 'Grok' && document.getElementById('chat-model').disabled;
      const untouched = fixture.data.calls.length === index && document.getElementById('chat-input').value === 'Keep this draft';
      await fixture.resolveCatalog('grok');
      fixture.selectModel('grok-plain');
      const noEffort = document.getElementById('chat-effort-wrap').classList.contains('hidden');
      fixture.click('#chat-send'); await fixture.until(() => fixture.data.calls.length === index + 1);
      const payload = fixture.data.calls[index];
      fixture.selectProvider('claude');
      const providerLocked = document.getElementById('chat-provider-label').textContent === 'Grok'
        && !fixture.catalogRequests.some(item => !item.done);
      const stopAvailable = document.getElementById('chat-send').classList.contains('is-stop') && !document.getElementById('chat-send').disabled;
      fixture.click('#chat-send'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      fixture.selectProvider('claude'); fixture.enter('Draft while loading');
      const queueBlocked = fixture.queued().length === 0 && document.getElementById('chat-send').disabled;
      const failed = fixture.catalogRequests.findLast(item => item.id === 'claude' && !item.done);
      const showError = YAAM.showError;
      let failure;
      YAAM.showError = async (title, message) => { failure = [title, message]; };
      failed.done = true; failed.reject(Error('Catalog unavailable')); await fixture.settle();
      YAAM.showError = showError;
      if (document.getElementById('chat-catalog-error')) throw Error('The model popover must never contain a failure or Retry panel');
      if (document.querySelector('.chat-error')?.textContent.includes('Catalog unavailable')) throw Error('Catalog error leaked into transcript');
      fixture.selectProvider('claude'); await fixture.resolveCatalog('claude');
      return {blocked,staleIgnored,untouched,noEffort,payload,providerLocked,stopAvailable,queueBlocked,failure,draft:document.getElementById('chat-input').value,ready:!document.getElementById('chat-send').disabled};
    })()`);
    for (const key of ['blocked','staleIgnored','untouched','noEffort','providerLocked','stopAvailable','queueBlocked','ready']) assert.equal(result[key], true, key);
    assert.deepEqual([result.payload.provider,result.payload.model,result.payload.effort], ['grok','grok-plain','']);
    assert.equal(result.draft,'Draft while loading'); assert.deepEqual(result.failure, ['LLM Connectors','Could not load models.']);
  });

  await test('provider, model and effort snapshots survive queue editing, force-send and control changes', async () => {
    const result = await page(`(async () => {
      const index = fixture.data.calls.length;
      fixture.selectModel('claude-b'); fixture.selectEffort(1);
      const catalogCount = fixture.catalogRequests.length;
      fixture.selectProvider('claude');
      const retained = {model:document.getElementById('chat-model').value,effort:document.getElementById('chat-effort-value').textContent,catalogs:fixture.catalogRequests.length === catalogCount};
      // Mixed-provider queues can be restored from disk. An active turn locks
      // its provider controls, so create the three saved selections before Play.
      const entry = (id,text,provider,model,effort) => ({id,text,provider,model,effort,permissionMode:'ask',attachments:[],kb:[]});
      const pending = [entry('active','Active Claude','claude','claude-b','max'),
        entry('queued','Queued OpenAI','openai','gpt-b','xhigh'),entry('urgent','Urgent Grok','grok','grok-a','low')];
      const id = 'mixed-provider-queue';
      fixture.data.chats[id] = {id,title:id,provider:'claude',model:'claude-a',effort:'medium',messages:[],
        composerState:{version:1,draft:{text:'',quotes:[],attachments:[],kb:[],provider:'claude',model:'claude-a',effort:'medium',permissionMode:'ask'},
          queue:{paused:true,pending}}};
      const manualCatalog = YAAM.listProviderModels;
      YAAM.listProviderModels = async provider => fixture.catalogs[provider];
      YAAMChat.show(); await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      await fixture.until(()=>fixture.queued().length===3&&!document.getElementById('chat-model').disabled);
      fixture.click('#chat-queue-pause'); await fixture.until(() => fixture.data.calls.length === index + 1);
      YAAM.listProviderModels = manualCatalog;
      fixture.queueAction('Queued OpenAI','edit');
      fixture.enter('Queued OpenAI edited');
      const editHeld = document.getElementById('chat-input').value === 'Queued OpenAI edited' && !document.getElementById('chat-queue-edit').classList.contains('hidden');
      await fixture.resolveCatalog('openai');
      const restored = {model:document.getElementById('chat-model').value,effort:document.getElementById('chat-effort-value').textContent};
      fixture.enter('Queued OpenAI edited'); await fixture.resolveCatalog('claude');
      YAAM.listProviderModels = async provider => fixture.catalogs[provider];
      const rejected=document.querySelector('.chat-queue-icon--send').parentElement.disabled;
      fixture.finish(index,'Claude answer');await fixture.until(() => fixture.data.calls.length === index + 2);
      fixture.finish(index + 1,'OpenAI answer'); await fixture.until(() => fixture.data.calls.length === index + 3);
      fixture.finish(index + 2,'Grok answer'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const calls = fixture.data.calls.slice(index).map(call => ({provider:call.provider,model:call.model,effort:call.effort,prompt:call.prompt}));
      fixture.selectModel('claude-a'); fixture.selectEffort(1);
      const beforeCompact = fixture.data.calls.length;
      fixture.click('#chat-YAAM-compact'); await fixture.until(() => fixture.data.calls.length === beforeCompact + 1);
      const compact = fixture.data.calls[beforeCompact];
      fixture.click('#chat-send'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      return {retained,editHeld,restored,calls,rejected,compact:{provider:compact.provider,model:compact.model,effort:compact.effort}};
    })()`);
    assert.deepEqual(result.retained,{model:'claude-b',effort:'max',catalogs:true}); assert.equal(result.editHeld,true);
    assert.deepEqual(result.restored,{model:'gpt-b',effort:'xhigh'});
    assert.deepEqual(result.calls.map(call => [call.provider,call.model,call.effort]), [['claude','claude-b','max'],['openai','gpt-b','xhigh'],['grok','grok-a','low']]);
    assert.match(result.calls[1].prompt,/Queued OpenAI edited/);assert.equal(result.rejected,true);
    assert.deepEqual(result.compact,{provider:'claude',model:'claude-a',effort:'medium'});
  });

  await test('reported CLI context takes precedence over estimates and catalog windows across saved chats', async () => {
    const result = await page(`(async () => {
      fixture.catalogs.claude.models[0].contextWindow = 256000;
      const seed = {id:'chat-context-provenance',title:'Context provenance',provider:'claude',model:'claude-a',effort:'medium',messages:[
        {role:'user',content:'Keep our conversation in context.'},
        {role:'assistant',status:'complete',content:'I will preserve your instructions.',answerText:'I will preserve your instructions.'},
      ]};
      fixture.data.chats[seed.id] = seed; window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + seed.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open'); await fixture.settle();
      const before = document.getElementById('chat-context-count').textContent;
      const index = fixture.data.calls.length;
      fixture.enter('Continue with the chosen model.'); await fixture.until(() => fixture.data.calls.length === index + 1);
      fixture.context(index,{used:0,total:500000,usedKnown:false});
      const unknownUsage = document.getElementById('chat-context-count').textContent;
      fixture.context(index,{used:812,total:500000});
      const measured = document.getElementById('chat-context-count').textContent;
      fixture.catalogs.claude.models[0].contextWindow = 272000;
      fixture.selectEffort(1);
      const afterCatalogChange = document.getElementById('chat-context-count').textContent;
      fixture.finish(index,'A measured response.',{context:{used:850,total:500000,usedKnown:true,totalEstimated:false}});
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const saved = JSON.parse(JSON.stringify(fixture.data.chats[seed.id]));
      const reopened = {...JSON.parse(JSON.stringify(saved)),id:'chat-context-provenance-reopened'};
      fixture.data.chats[reopened.id] = reopened; window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + reopened.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + reopened.id + '"] .chat-history-open'); await fixture.settle();
      const restored = document.getElementById('chat-context-count').textContent;
      const next = fixture.data.calls.length;
      fixture.enter('This provider returns no usage measurement.'); await fixture.until(() => fixture.data.calls.length === next + 1);
      fixture.finish(next,'Response without a measurement.',{context:{used:0,total:500000,usedKnown:false,totalEstimated:false}});
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const unavailable = document.getElementById('chat-context-count').textContent;
      const savedUnknown = fixture.data.chats[reopened.id].messages.at(-1).context;
      const legacy = {...JSON.parse(JSON.stringify(saved)),id:'chat-context-provenance-legacy'};
      delete legacy.messages.at(-1).context.usedKnown;
      fixture.data.chats[legacy.id] = legacy; window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + legacy.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + legacy.id + '"] .chat-history-open'); await fixture.settle();
      return {before,unknownUsage,measured,afterCatalogChange,restored,unavailable,saved:saved.messages.at(-1).context,savedUnknown,legacy:document.getElementById('chat-context-count').textContent};
    })()`);
    assert.ok(result.before.startsWith('—') && result.before.endsWith(' / 256k'));
    assert.ok(result.unknownUsage.startsWith('—') && result.unknownUsage.endsWith(' / 500k'));
    assert.equal(result.measured,'812 / 500k'); assert.equal(result.afterCatalogChange,'812 / 500k');
    assert.equal(result.restored,'850 / 500k');
    assert.deepEqual(result.saved,{used:850,total:500000,usedKnown:true,totalEstimated:false,provider:'claude',model:'claude-a'});
    assert.deepEqual(result.savedUnknown,{used:0,total:500000,usedKnown:false,totalEstimated:false,provider:'claude',model:'claude-a'});
    assert.equal(result.unavailable, '850 / 500k', 'retain the last CLI reading while usage is unavailable');
    assert.ok(result.legacy.startsWith('—') && result.legacy.endsWith(' / 500k'));
  });


  await test('missing CLI window reuses a reported capacity only for the same provider and model', async () => {
    const result = await page(`(async () => {
      delete fixture.catalogs.claude.models[0].contextWindow;
      const counts = [];
      for (const [name, historyProvider, historyModel] of [
        ['matching','claude','claude-a'], ['other-model','claude','claude-b'], ['other-provider','grok','claude-a'],
      ]) {
        const seed = {id:'chat-window-' + name,title:name,provider:'claude',model:'claude-a',effort:'medium',messages:[
          {role:'user',content:'First request.'},
          {role:'assistant',status:'complete',content:'First answer.',context:{used:800,total:500000,usedKnown:true,totalEstimated:false,provider:historyProvider,model:historyModel}},
          {role:'user',content:'Continue.'},
          {role:'assistant',status:'complete',content:'No window in this response.',context:{used:1200,total:200000,usedKnown:true,totalEstimated:true,provider:'claude',model:'claude-a'}},
        ]};
        fixture.data.chats[seed.id] = seed; window.YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="' + seed.id + '"] .chat-history-open'));
        fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open'); await fixture.settle();
        counts.push(document.getElementById('chat-context-count').textContent);
      }
      return counts;
    })()`);
    assert.deepEqual(result.map((count) => count.replace(',', '.')), ['1.2k / 500k', '1.2k / —', '1.2k / —']);
  });


  await test('declared code and structured-data languages keep their source, highlight and copy correctly', async () => {
    const samples = [
      ['java', 'public class Main {\n    public static void main(String[] args) {\n        System.out.println("Hello, World!");\n    }\n}'],
      ['python', 'def hello():\n    print("caffè ☕")'],
      ['javascript', 'const text = "<div>literal</div>";'],
      ['html', '<script>alert("literal")</script>'],
      ['css', 'body { color: red; }'],
      ['sql', 'SELECT name FROM dolphins WHERE id = 1;'],
      ['json', '{"name":"delfino","age":5}'],
      ['yaml', 'name: delfino\nactive: true'],
      ['xml', '<root><name>delfino</name></root>'],
      ['csv', 'nome,eta\nDelfino,5'],
      ['tsv', 'nome\teta\nDelfino\t5'],
      ['svg', '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>'],
      ['mermaid', 'flowchart LR\n  A --> B'],
      ['srt', '1\n00:00:01,000 --> 00:00:03,000\nCiao oceano!'],
      ['vtt', 'WEBVTT\n\n00:01.000 --> 00:03.000\nCiao oceano!'],
    ];
    const result = await page(`(async () => {
      const holder = document.createElement('div'); holder.id = 'code-formats-fixture'; holder.className = 'chat-bubble-assistant markdown-body';
      const samples = ${JSON.stringify(samples)};
      holder.innerHTML = samples.map(([lang,code]) => renderMarkdown('~~~' + lang + '\\n' + code + '\\n~~~')).join('');
      document.getElementById('chat-thread').append(holder);
      const blocks = [...holder.querySelectorAll('.markdown-code-block')];
      const sources = blocks.map(block => block.querySelector('pre code').textContent);
      const highlighted = blocks.slice(0,9).every(block => block.querySelector('[class^="hljs-"]'));
      const unsafeNodes = holder.querySelector('script,svg,iframe') !== null;
      const button = blocks[0].querySelector('.markdown-code-copy');
      const localized = button.getAttribute('aria-label'); button.click();
      await fixture.until(() => button.dataset.copied === 'true');
      const copied = fixture.data.codesCopied.at(-1);
      const feedback = button.title;
      const colors = {};
      for (const theme of ['light','dark']) {
        document.documentElement.setAttribute('data-theme',theme);
        colors[theme] = ['.hljs-keyword','.hljs-string','.hljs-title'].map(selector => getComputedStyle(blocks[0].querySelector(selector)).color);
      }
      document.documentElement.setAttribute('data-theme','light');
      holder.remove();
      return {sources,highlighted,unsafeNodes,localized,copied,feedback,colors,count:blocks.length};
    })()`);
    assert.equal(result.count, samples.length); assert.deepEqual(result.sources, samples.map(([,code]) => code));
    assert.equal(result.highlighted,true); assert.equal(result.unsafeNodes,false);
    assert.equal(result.localized,'Copia codice'); assert.equal(result.feedback,'Copiato!'); assert.equal(result.copied,samples[0][1]);
    assert.equal(new Set(result.colors.light).size,3); assert.equal(new Set(result.colors.dark).size,3);
    assert.notDeepEqual(result.colors.light,result.colors.dark);
  });

  await test('all 23 dolphin content categories match their documented support in Chat and workflow output', async () => {
    const result = await page(`(async () => {
      const cases = ${JSON.stringify(contentTypes)};
      const canvas = document.createElement('canvas'); canvas.width=400; canvas.height=180;
      const draw = canvas.getContext('2d'); draw.fillStyle='#f6f8fa';draw.fillRect(0,0,400,180);
      draw.fillStyle='#0077b6';draw.fillRect(45,85,60,70);draw.fillRect(155,45,60,110);draw.fillRect(265,20,60,135);
      draw.fillStyle='#24292f';draw.font='14px sans-serif';draw.fillText('Rilevamenti',20,18);
      const images = {png:canvas.toDataURL('image/png'),jpeg:canvas.toDataURL('image/jpeg'),webp:canvas.toDataURL('image/webp')};
      cases.forEach(item => item.source = item.source.replace(/\{\{(png|jpeg|webp)\}\}/g, (_,format) => images[format]));
      const seed = {id:'chat-content-types',title:'Audit 23 tipi',provider:'claude',model:'claude-a',effort:'medium',messages:
        cases.flatMap(item => [{role:'user',content:item.id+'. '+item.name},{role:'assistant',status:'complete',content:item.source,answerText:item.source}])};
      fixture.data.chats[seed.id]=seed;window.YAAMChat.show();
      await fixture.until(()=>document.querySelector('[data-chat-id="chat-content-types"] .chat-history-open'));
      fixture.click('[data-chat-id="chat-content-types"] .chat-history-open');await fixture.settle();
      window.YAAMChat.active()?.hydrateAll?.();await fixture.settle();
      const inspect = async (holders) => {
        await fixture.until(() => holders.every(holder => !holder.querySelector('.markdown-mermaid-preview:not(:has(img.markdown-mermaid-image))')));
        await Promise.all(holders.flatMap(holder=>[...holder.querySelectorAll('img')]).map(async image=>{image.loading='eager';await image.decode();}));
        return holders.map((holder,index) => ({id:cases[index].id,mode:cases[index].mode,text:holder.textContent,
          counts:Object.fromEntries(Object.keys(cases[index].counts).map(selector=>[selector,holder.querySelectorAll(selector).length])),
          code:[...holder.querySelectorAll('pre code')].map(code=>code.textContent),
          images:[...holder.querySelectorAll('img')].map(image=>[image.naturalWidth,image.naturalHeight]),
          activeMarkup:holder.querySelectorAll('script,iframe,object,embed,canvas,audio,video').length,
          overflow:holder.scrollWidth>holder.clientWidth+1,
        }));
      };
      const chatHolders=[...document.querySelectorAll('#chat-thread .chat-bubble-assistant')];
      const chat=await inspect(chatHolders);
      const chatHolder = index => {
        window.YAAMChat.active().hydrateAll();
        return document.querySelectorAll('#chat-thread .chat-bubble-assistant')[index];
      };
      chatHolder(20).querySelector('a[href^="https:"]').click();
      chatHolder(6).querySelector('.markdown-code-copy').click();
      await fixture.until(()=>fixture.data.codesCopied.at(-1)===cases[6].code[0]);
      const disclosure=chatHolder(19).querySelector('details');disclosure.querySelector('summary').click();
      const disclosureWorks=disclosure.open;
      const noteHolder=chatHolder(20);noteHolder.querySelector('a[data-markdown-footnote]').click();
      const noteWorks=noteHolder.contains(document.activeElement) && document.activeElement.id.includes('-note-');
      const output=document.getElementById('execution-output'),dialog=document.getElementById('execution-dialog');
      output.innerHTML=cases.map(item=>'<section data-content-type="'+item.id+'">'+window.YAAMLlmOutput.formatHtml(item.source)+'</section>').join('');
      const guard=event=>{if(event.target.closest('a'))event.preventDefault();};output.addEventListener('click',guard);
      dialog.showModal();await fixture.settle();
      const workflowHolders=[...output.querySelectorAll(':scope > section')];
      const workflow=await inspect(workflowHolders);
      workflowHolders[20].querySelector('a[href^="https:"]').click();
      workflowHolders[6].querySelector('.markdown-code-copy').click();
      await fixture.until(()=>workflowHolders[6].querySelector('.markdown-code-copy').dataset.copied==='true');
      const copied=fixture.data.codesCopied.at(-1),links=fixture.data.linksOpened.slice(-2);
      output.removeEventListener('click',guard);dialog.close();output.replaceChildren();
      return {chat,workflow,copied,links,disclosureWorks,noteWorks,executed:Boolean(window.fixtureUnexpectedExecution),url:location.href};
    })()`);
    for (const surface of ['chat','workflow']) {
      assert.equal(result[surface].length,23);
      for (const item of result[surface]) {
        const expected=contentTypes[item.id-1], name=surface+': '+expected.name;
        assert.deepEqual(item.counts,expected.counts,name);
        for (const text of expected.text || []) assert.ok(item.text.includes(text),name+': '+text);
        if (expected.code) assert.deepEqual(item.code,expected.code,name+' source');
        assert.equal(item.images.length,expected.images || 0,name+' images');
        for (const dimensions of item.images) {
          if (expected.id === 13) assert.ok(dimensions.every(size => size > 0), name+' image decoding');
          else assert.deepEqual(dimensions,expected.imageDimensions || [400,180],name+' image decoding');
        }
        assert.equal(item.activeMarkup,0,name+' active markup');assert.equal(item.overflow,false,name+' overflow');
      }
    }
    assert.equal(result.disclosureWorks,true);assert.equal(result.noteWorks,true);assert.equal(result.executed,false);
    assert.equal(result.copied,contentTypes[6].code[0]);
    assert.deepEqual(result.links,['https://it.wikipedia.org/wiki/Delfino','https://it.wikipedia.org/wiki/Delfino']);
    assert.match(result.url,/project-offline\.html$/);
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-content-types-results.json'),JSON.stringify({categories:contentTypes.map(({id,name,mode})=>({id,name,mode})),surfaces:['Chat','Workflow Test Execution'],passed:true},null,2));
  });

  await test('the dolphin boat SVG decodes with its geometry and exact copyable source in Chat and workflow', async () => {
    const example = contentTypes[10];
    const result = await page(`(async () => {
      const source=${JSON.stringify(example.source)};
      const seed={id:'chat-svg-boat',title:'Barchetta SVG',provider:'claude',model:'claude-a',effort:'medium',messages:[
        {role:'user',content:'Disegna una barchetta al tramonto.'},
        {role:'assistant',status:'complete',content:source,answerText:source}
      ]};
      fixture.data.chats[seed.id]=seed;window.YAAMChat.show();
      await fixture.until(()=>document.querySelector('[data-chat-id="chat-svg-boat"] .chat-history-open'));
      fixture.click('[data-chat-id="chat-svg-boat"] .chat-history-open');await fixture.settle();
      const inspect=async holder=>{
        const figure=holder.querySelector('figure.markdown-svg-preview'),img=figure?.querySelector('img.markdown-svg-image');
        if(!img)throw new Error('SVG preview image missing');img.loading='eager';await img.decode();
        const canvas=document.createElement('canvas');canvas.width=480;canvas.height=320;
        const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);
        const pixel=(x,y)=>[...ctx.getImageData(x,y,1,1).data];
        const code=holder.querySelector('.markdown-code-block'),button=code.querySelector('.markdown-code-copy');button.click();
        await fixture.until(()=>button.dataset.copied==='true');
        return {natural:[img.naturalWidth,img.naturalHeight],caption:figure.querySelector('figcaption').textContent,alt:img.alt,
          isolated:img.src.startsWith('data:image/svg+xml;')&&!img.classList.contains('markdown-image'),
          previewBeforeSource:figure.nextElementSibling===code,source:code.querySelector('pre code').textContent,copied:fixture.data.codesCopied.at(-1),
          highlighted:Boolean(code.querySelector('.hljs-tag')),activeNodes:holder.querySelectorAll('svg,script,iframe,object,embed').length,
          pixels:{sun:pixel(350,145),sea:pixel(20,260),hull:pixel(230,235),whiteSail:pixel(215,180),yellowSail:pixel(252,190),
            skyTop:pixel(20,30),skyBottom:pixel(20,170),corner:pixel(0,0)}};
      };
      const chat=await inspect(document.querySelector('#chat-thread .chat-bubble-assistant'));
      const output=document.getElementById('execution-output'),dialog=document.getElementById('execution-dialog');
      output.innerHTML=window.YAAMLlmOutput.formatHtml(source);dialog.showModal();await fixture.settle();
      const workflow=await inspect(output);dialog.close();output.replaceChildren();
      document.getElementById('chat-thread').scrollTop=0;await fixture.settle();
      return {chat,workflow};
    })()`);
    for (const surface of ['chat','workflow']) {
      const item=result[surface];assert.deepEqual(item.natural,[480,320],surface);
      assert.equal(item.caption,'Anteprima SVG');assert.equal(item.alt,'Una barchetta sul mare al tramonto');
      assert.equal(item.isolated,true);assert.equal(item.previewBeforeSource,true);assert.equal(item.highlighted,true);assert.equal(item.activeNodes,0);
      assert.equal(item.source,example.code[0]);assert.equal(item.copied,example.code[0]);
      assert.deepEqual(item.pixels.sun,[255,232,163,255]);assert.deepEqual(item.pixels.sea,[40,127,158,255]);
      assert.deepEqual(item.pixels.hull,[73,53,72,255]);assert.deepEqual(item.pixels.whiteSail,[255,248,236,255]);
      assert.deepEqual(item.pixels.yellowSail,[255,209,102,255]);assert.equal(item.pixels.corner[3],0);
      assert.ok(item.pixels.skyTop[0]<item.pixels.skyBottom[0]&&item.pixels.skyTop[2]>item.pixels.skyBottom[2],surface+' gradient is retained');
    }
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-svg-preview.png'),(await win.webContents.capturePage()).toPNG());
    process.stdout.write('SCREENSHOT /private/tmp/YAAM-svg-preview.png\n');
  });

  await test('nested SVG fences and namespace normalization render while partial or malformed sources stay code', async () => {
    const graphic='<svg viewBox="0 0 40 20"><rect width="40" height="20" fill="#0077b6"/></svg>';
    const fence=(language,body)=>'```'+language+'\n'+body+'\n```';
    const valid=[fence('svg',graphic),fence('xml',graphic),fence('html',graphic),
      fence('svg',graphic).split('\n').map(line=>'> '+line).join('\n'),
      '- Grafica\n\n'+fence('svg',graphic).split('\n').map(line=>'  '+line).join('\n'),
      '<details open>\n<summary>Grafica</summary>\n\n'+fence('svg',graphic)+'\n\n</details>'];
    const invalid=[
      ['unclosed fence','```svg\n'+graphic,graphic],
      ['partial XML',fence('svg','<svg><path d="M0'),'<svg><path d="M0'],
      ['malformed XML',fence('svg','<svg><g></svg>'),'<svg><g></svg>'],
      ['extra root',fence('svg',graphic+'<p>extra</p>'),graphic+'<p>extra</p>'],
      ['non-SVG XML',fence('xml','<root><svg/></root>'),'<root><svg/></root>'],
      ['HTML document',fence('html','<html><body>'+graphic+'</body></html>'),'<html><body>'+graphic+'</body></html>'],
      ['wrong namespace',fence('svg','<svg xmlns="https://example.invalid/not-svg"/>'),'<svg xmlns="https://example.invalid/not-svg"/>'],
      ['DTD entity',fence('svg','<!DOCTYPE svg [<!ENTITY color "red">]><svg/>'),'<!DOCTYPE svg [<!ENTITY color "red">]><svg/>'],
    ];
    const result=await page(`(async()=>{
      const valid=${JSON.stringify(valid)},invalid=${JSON.stringify(invalid)},surfaces=[];
      for(const render of [renderMarkdown,window.YAAMLlmOutput.formatHtml]){
        const holder=document.createElement('div');holder.className='markdown-body';document.getElementById('chat-thread').append(holder);
        const accepted=[];
        for(const source of valid){
          holder.innerHTML=render(source);const img=holder.querySelector('.markdown-svg-image');
          if(!img)throw new Error('Missing nested or namespace-normalized preview: '+source);img.loading='eager';await img.decode();
          const canvas=document.createElement('canvas');canvas.width=40;canvas.height=20;const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0,40,20);
          accepted.push({previews:holder.querySelectorAll('.markdown-svg-preview').length,source:holder.querySelector('pre code')?.textContent,pixel:[...ctx.getImageData(20,10,1,1).data]});
        }
        const rejected=invalid.map(([name,source])=>{holder.innerHTML=render(source);return {name,previews:holder.querySelectorAll('.markdown-svg-preview').length,source:holder.querySelector('pre code')?.textContent};});
        holder.remove();surfaces.push({accepted,rejected});
      }
      return surfaces;
    })()`);
    for(const surface of result){
      assert.equal(surface.accepted.length,valid.length);
      for(const item of surface.accepted){assert.equal(item.previews,1);assert.equal(item.source,graphic);assert.deepEqual(item.pixel,[0,119,182,255]);}
      for(const [index,item] of surface.rejected.entries()){assert.equal(item.previews,0,item.name);assert.equal(item.source,invalid[index][2],item.name);}
    }
  });

  await test('streaming SVG becomes a preview only when the closing fence arrives', async () => {
    const graphic=contentTypes[10].code[0];
    const result=await page(`(async()=>{
      const index=fixture.data.calls.length,graphic=${JSON.stringify(graphic)};
      fixture.enter('Mostra ancora la barchetta.');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.emit(index,'\x60\x60\x60svg\\n'+graphic);await fixture.settle();
      const current=()=>[...document.querySelectorAll('#chat-thread .chat-bubble-assistant')].at(-1);
      const partial={previews:current().querySelectorAll('.markdown-svg-preview').length,source:current().querySelector('pre code')?.textContent};
      fixture.emit(index,'\\n\x60\x60\x60');await fixture.settle();
      const image=current().querySelector('.markdown-svg-image');if(!image)throw new Error('Closing fence did not enable preview');image.loading='eager';await image.decode();
      const complete={previews:current().querySelectorAll('.markdown-svg-preview').length,natural:[image.naturalWidth,image.naturalHeight],source:current().querySelector('pre code')?.textContent};
      fixture.finish(index);await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {partial,complete};
    })()`);
    assert.deepEqual(result.partial,{previews:0,source:graphic});
    assert.deepEqual(result.complete,{previews:1,natural:[480,320],source:graphic});
  });

  await test('SVG scripts, handlers, foreign content and external resources remain isolated from the app', async () => {
    const hostile=`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="80" height="40" onload="parent.fixtureSvgExecuted=true">
      <script>parent.fixtureSvgExecuted=true;fetch('https://svg-preview.invalid/script')</script>
      <script href="https://svg-preview.invalid/script.js"/>
      <style>@import url('https://svg-preview.invalid/style.css');rect{filter:url('https://svg-preview.invalid/filter.svg#f')}</style>
      <image href="https://svg-preview.invalid/pixel.png" width="20" height="20" onerror="parent.fixtureSvgExecuted=true"/>
      <use xlink:href="https://svg-preview.invalid/shapes.svg#shape"/>
      <foreignObject width="80" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><img src="https://svg-preview.invalid/html.png" onerror="parent.fixtureSvgExecuted=true"/><script>parent.fixtureSvgExecuted=true</script></div></foreignObject>
      <a href="https://svg-preview.invalid/navigate"><rect x="30" width="20" height="20" fill="green" onclick="parent.fixtureSvgExecuted=true"/></a>
    </svg>`;
    const beforeRequests=networkRequests.length;
    const result=await page(`(async()=>{
      window.fixtureSvgExecuted=false;const source=${JSON.stringify('```svg\n'+hostile+'\n```')},results=[];
      const originalLocation=location.href;
      for(const render of [renderMarkdown,window.YAAMLlmOutput.formatHtml]){
        const holder=document.createElement('div');holder.className='chat-bubble-assistant markdown-body';holder.innerHTML=render(source);document.getElementById('chat-thread').append(holder);
        for(const img of holder.querySelectorAll('img.markdown-svg-image')){img.loading='eager';await img.decode().catch(()=>{});img.click();}
        const button=holder.querySelector('.markdown-code-copy');button.click();await fixture.until(()=>button.dataset.copied==='true');
        results.push({active:holder.querySelectorAll('svg,script,iframe,object,embed,foreignObject,[onload],[onerror],[onclick]').length,copied:fixture.data.codesCopied.at(-1)});
        holder.remove();
      }
      await new Promise(resolve=>setTimeout(resolve,100));
      return {results,executed:window.fixtureSvgExecuted,navigated:location.href!==originalLocation};
    })()`);
    for(const item of result.results){assert.equal(item.active,0);assert.equal(item.copied,hostile);}
    assert.equal(result.executed,false);assert.equal(result.navigated,false);
    assert.deepEqual(networkRequests.slice(beforeRequests).filter(url=>url.includes('svg-preview.invalid')),[],'SVG attempted an external resource request');
  });

  await test('SVG previews and retained code stay within narrow Chat and workflow panels', async () => {
    win.setContentSize(1000,600);
    try {
      const result=await page(`(async()=>{
        document.documentElement.style.setProperty('--project-sidebar-width','1000px');document.documentElement.style.setProperty('--chat-history-width','1000px');
        const source=${JSON.stringify(contentTypes[10].source)};
        const inspect=async holder=>{
          for(const img of holder.querySelectorAll('.markdown-svg-image')){img.loading='eager';await img.decode();}
          const bounds=holder.getBoundingClientRect();
          return {overflow:holder.scrollWidth>holder.clientWidth+1,images:[...holder.querySelectorAll('.markdown-svg-image')].map(img=>{
            const r=img.getBoundingClientRect();return {width:r.width,height:r.height,bounded:r.left>=bounds.left-1&&r.right<=bounds.right+1,ratio:r.width/r.height};
          }),codeOverflow:holder.querySelector('.markdown-code-block').scrollWidth>holder.querySelector('.markdown-code-block').clientWidth+1};
        };
        const holder=document.createElement('div');holder.className='chat-bubble-assistant markdown-body';holder.innerHTML=renderMarkdown(source);document.getElementById('chat-thread').replaceChildren(holder);
        await fixture.settle();const chat=await inspect(holder);
        const output=document.getElementById('execution-output'),dialog=document.getElementById('execution-dialog');output.innerHTML=window.YAAMLlmOutput.formatHtml(source);dialog.showModal();await fixture.settle();
        const workflow=await inspect(output);dialog.close();output.replaceChildren();holder.remove();
        return {chat,workflow};
      })()`);
      for(const surface of ['chat','workflow']){
        const item=result[surface];assert.equal(item.overflow,false,surface);assert.equal(item.codeOverflow,false,surface);assert.equal(item.images.length,1);
        for(const img of item.images){assert.equal(img.bounded,true,surface);assert.ok(img.width>100&&img.height>50&&img.height<=390,surface);assert.ok(Math.abs(img.ratio-1.5)<0.02,surface+' aspect ratio');}
      }
    } finally {
      await page(`document.documentElement.style.setProperty('--project-sidebar-width','240px');document.documentElement.style.setProperty('--chat-history-width','256px');`);
      win.setContentSize(1100,720);
    }
  });

  await test('the knowledge-base tooltip stays above its icon and clear of the context counter', async () => {
    // The previous test resized the window, and a late layout can move the button
    // away from the pointer: aim again until the pointer really hovers it.
    let hovered = false;
    for (let attempt = 0; attempt < 10 && !hovered; attempt++) {
      const point = await page(`(async () => {
        for (let wait = 0; wait < 50; wait++) {
          await fixture.settle(); const button = document.getElementById('chat-kb-add'), rect = button.getBoundingClientRect();
          const x = Math.round(rect.x+rect.width/2), y = Math.round(rect.y+rect.height/2);
          if (button.contains(document.elementFromPoint(x, y))) return {x, y};
        }
        throw new Error('The knowledge-base button is not reachable');
      })()`);
      if (attempt) win.webContents.sendInputEvent({type:'mouseMove',x:1,y:1});
      win.webContents.sendInputEvent({type:'mouseMove',...point});
      hovered = await page(`(async () => {
        for (let frame = 0; frame < 10; frame++) { await fixture.settle(); if (document.getElementById('chat-kb-add').matches(':hover')) return true; }
        return false;
      })()`);
    }
    assert.ok(hovered, 'the pointer must hover the knowledge-base button');
    // A hidden window can paint the hover frame late: wait for the fade-in to end.
    const result = await page(`(async () => {
      const button = document.getElementById('chat-kb-add'); const style = getComputedStyle(button,'::before');
      const deadline = Date.now() + 3000;
      while (Number(style.opacity) <= 0.99 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve,20));
      const rect = button.getBoundingClientRect(); const matrix = new DOMMatrix(style.transform);
      return {position:style.position,bottom:innerHeight-parseFloat(style.bottom)+matrix.f,iconTop:rect.top,
        center:parseFloat(style.left)+parseFloat(style.width)/2+matrix.e,iconCenter:rect.x+rect.width/2,opacity:style.opacity};
    })()`);
    assert.equal(result.position,'fixed'); assert.ok(result.bottom < result.iconTop,result.bottom + ' below ' + result.iconTop);
    assert.ok(Math.abs(result.center-result.iconCenter)<2); assert.ok(Number(result.opacity)>0.99,'tooltip opacity '+result.opacity);
  });

  await test('attachment suggestions support keyboard selection, chip clicks, Escape and literal filenames', async () => {
    const result = await page(`(async () => {
      const listChats = window.YAAM.listChats;
      window.YAAM.listChats = async () => ({ ok: true, chats: Object.values(fixture.data.chats)
        .filter(chat => chat.id === 'chat-mention-controls') });
      window.YAAM.listProviderModels = async id => fixture.catalogs[id];
      fixture.mentionKey = key => document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
      fixture.mentionMarks = () => [...document.querySelectorAll('#chat-input-highlights .chat-mention')].map(node => node.textContent);
      fixture.currentRequest = index => JSON.parse(fixture.data.calls[index].prompt.split('Current user message (JSON):')[1]);
      await fixture.openMentionChat('chat-mention-controls');
      window.YAAM.chooseChatFiles = async () => [
        {name:'Rapporto delfini – settembre.pdf',path:'/offline/Rapporto delfini – settembre.pdf'},
        {name:'foto.png',path:'/offline/foto.png'},
      ];
      fixture.click('#chat-attach'); await fixture.settle();
      const before = fixture.data.calls.length;
      fixture.input('Confronta @');
      const suggestions = [...document.querySelectorAll('#chat-mention-list [role=option]')].map(node => node.querySelector('.chat-mention-name').textContent);
      const localized = {heading:document.querySelector('.chat-mention-heading').textContent,chip:document.querySelector('#chat-attachments .chat-chip-mention').getAttribute('aria-label')};
      fixture.mentionKey('ArrowDown');
      const selected = document.querySelector('#chat-mention-list [aria-selected=true] .chat-mention-name')?.textContent;
      fixture.mentionKey('Enter');await fixture.settle();
      const keyboard = {text:document.getElementById('chat-input').value,marks:fixture.mentionMarks(),closed:document.getElementById('chat-mention-menu').classList.contains('hidden')};
      fixture.input('Leggi @Rapp'); fixture.mentionKey('Tab'); await fixture.settle();
      const tab = {text:document.getElementById('chat-input').value,marks:fixture.mentionMarks()};
      fixture.input('@foto.png, grazie');
      const input = document.getElementById('chat-input'); input.setSelectionRange(4,4); input.dispatchEvent(new Event('click',{bubbles:true}));
      fixture.mentionKey('Tab'); const punctuation = input.value;
      fixture.input('Guarda '); fixture.click('#chat-attachments .chat-chip-mention'); await fixture.settle();
      const chip = {text:document.getElementById('chat-input').value,marks:fixture.mentionMarks(),focused:document.activeElement.id};
      fixture.input('Guarda @sconosciuto senza perdere il testo');
      const empty = document.querySelector('.chat-mention-empty')?.textContent;
      fixture.click('#chat-attachments .chat-chip-mention');
      const preservedProse = document.getElementById('chat-input').value;
      fixture.input('@'); fixture.mentionKey('Escape');
      const escaped = document.getElementById('chat-mention-menu').classList.contains('hidden');
      fixture.input('Contatta user@foto.png e consulta @foto.png.'); await fixture.settle();
      const email = fixture.mentionMarks();
      const photo = [...document.querySelectorAll('#chat-attachments .chat-chip')].find(node => node.querySelector('.chat-chip-name').textContent === 'foto.png');
      photo.querySelector('button:last-child').click(); await fixture.settle();
      const removed = fixture.mentionMarks();
      window.YAAM.listChats = listChats;
      return {suggestions,localized,selected,keyboard,tab,punctuation,chip,empty,preservedProse,escaped,email,removed,calls:fixture.data.calls.length-before};
    })()`);
    assert.deepEqual(result.suggestions,['Rapporto delfini – settembre.pdf','foto.png']); assert.equal(result.selected,'foto.png');
    assert.deepEqual(result.keyboard,{text:'Confronta @foto.png ',marks:['@foto.png'],closed:true});
    assert.deepEqual(result.tab,{text:'Leggi @Rapporto delfini – settembre.pdf ',marks:['@Rapporto delfini – settembre.pdf']});
    assert.equal(result.punctuation,'@foto.png, grazie');
    assert.deepEqual(result.chip,{text:'Guarda @Rapporto delfini – settembre.pdf ',marks:['@Rapporto delfini – settembre.pdf'],focused:'chat-input'});
    assert.deepEqual(result.localized,{heading:'Allegati',chip:'Tagga allegato: Rapporto delfini – settembre.pdf'});
    assert.equal(result.empty,'Nessun allegato corrispondente');
    assert.equal(result.preservedProse,'Guarda @sconosciuto senza perdere il testo @Rapporto delfini – settembre.pdf ');
    assert.equal(result.escaped,true); assert.deepEqual(result.email,['@foto.png']); assert.deepEqual(result.removed,[]); assert.equal(result.calls,0);
  });

  for (const provider of ['openai', 'claude', 'grok', 'qwen', 'antigravity']) {
    await test(`local slash actions ${provider}: model and effort persist, controls open, draft references survive`, async () => {
      const result = await page(`(async () => {
        const provider=${JSON.stringify(provider)},d=fixture.data,id='slash-local-selection-'+provider;
        const previous={settings:YAAM.getSettingsSync,catalog:YAAM.listProviderModels,files:YAAM.chooseChatFiles};
        YAAM.getSettingsSync=()=>({theme:'light',connectors:Object.fromEntries(['openai','claude','grok','qwen','antigravity'].map(id=>[id,'connected']))});
        YAAM.listProviderModels=async name=>({ok:true,defaultModel:name+'-a',models:[{id:name+'-a',label:name+' A',efforts:['low','medium','high']},{id:name+'-b',label:name+' B',efforts:['low','high']}],efforts:['low','medium','high']});
        const attachment={name:'slash-reference.txt',path:'/offline/slash-reference.txt'};
        YAAM.chooseChatFiles=async()=>[attachment];
        const open=async target=>{YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+target+'"] .chat-history-open'));fixture.click('[data-chat-id="'+target+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===target&&!document.getElementById('chat-model').disabled);};
        const submit=async command=>{fixture.input(command);await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.settle();};
        try {
          d.chats[id]={id,title:id,provider,model:provider+'-a',effort:'medium',permissionMode:'ask',messages:[{role:'user',content:'Existing request'},{role:'assistant',provider,status:'complete',content:'Existing response'}]};
          await open(id);
          // The reusable initial pane intentionally keeps its existing catalog.
          // Cross a provider boundary to request this test's new fixture catalog.
          for(const name of [provider==='openai'?'claude':'openai',provider]) {
            fixture.click('#chat-provider-button');
            document.querySelector('#chat-provider-list [data-provider="'+name+'"]').click();
            await fixture.until(()=>document.getElementById('chat-model').value===name+'-a'&&!document.getElementById('chat-model').disabled);
            fixture.click('#chat-provider-close');
          }
          fixture.click('#chat-attach');await fixture.until(()=>document.querySelectorAll('#chat-attachments .chat-chip-name').length===1);
          YAAMChat.composeQuote('La citazione resta allegata.');await fixture.settle();
          const before=d.calls.length,menus=[];
          for(const command of ['/model','/effort','/permissions']) {
            await submit(command);
            const permission=command==='/permissions',menu=document.getElementById(permission?'chat-permission-menu':'chat-provider-menu');
            menus.push({command,open:!menu.classList.contains('hidden')&&menu.matches(':popover-open'),draft:document.getElementById('chat-input').value,calls:d.calls.length-before});
            fixture.click(permission?'#chat-permission-close':'#chat-provider-close');
          }
          await submit('/model '+provider+'-b');
          const selectedModel=document.getElementById('chat-model').value;
          fixture.click('#chat-provider-close');
          await submit('/effort low');
          fixture.click('#chat-provider-close');
          await YAAMChat.flushPendingState();
          const draft=JSON.parse(JSON.stringify(d.chats[id].composerState.draft));
          fixture.click('#chat-new');await fixture.settle();await open(id);
          const restored={model:document.getElementById('chat-model').value,effort:document.getElementById('chat-effort').value,quotes:fixture.quotes(),attachments:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(item=>item.textContent),text:document.getElementById('chat-input').value};
          const localCalls=d.calls.length-before;
          fixture.input('Continua con la selezione scelta.');await fixture.settle();fixture.click('#chat-send');await fixture.until(()=>d.calls.length===before+1);
          const payload=JSON.parse(JSON.stringify(d.calls.at(-1)));
          fixture.finish(before,'Selection received');await fixture.until(()=>!YAAMChat.active().isRunning);await YAAMChat.flushPendingState();
          return {menus,selectedModel,draft,restored,localCalls,payload,attachment,errors:d.errors};
        } finally {YAAM.getSettingsSync=previous.settings;YAAM.listProviderModels=previous.catalog;YAAM.chooseChatFiles=previous.files;}
      })()`);
      assert.deepEqual(result.menus, ['/model', '/effort', '/permissions'].map(command => ({command,open:true,draft:'',calls:0})));
      assert.equal(result.selectedModel, provider+'-b');
      assert.equal(result.draft.provider, provider);assert.equal(result.draft.model, provider+'-b');assert.equal(result.draft.effort, 'low');
      assert.deepEqual(result.draft.attachments, [result.attachment]);assert.deepEqual(result.draft.quotes, ['La citazione resta allegata.']);
      assert.deepEqual(result.restored, {model:provider+'-b',effort:'0',quotes:['"La citazione resta allegata."'],attachments:['slash-reference.txt'],text:''});
      assert.equal(result.localCalls, 0);assert.equal(result.payload.provider, provider);assert.equal(result.payload.model, provider+'-b');assert.equal(result.payload.effort, 'low');
      assert.deepEqual(result.payload.attachments, [result.attachment]);assert.match(result.payload.prompt,/La citazione resta allegata\./);assert.match(result.payload.prompt,/Continua con la selezione scelta\./);
      assert.deepEqual(result.errors, []);
    });

    await test(`local slash actions ${provider}: agents opens only the OpenAI archive`, async () => {
      const result=await page(`(async()=>{
        const provider=${JSON.stringify(provider)},d=fixture.data,id='slash-local-agents-'+provider;
        const previous={settings:YAAM.getSettingsSync,catalog:YAAM.listProviderModels};
        YAAM.getSettingsSync=()=>({theme:'light',connectors:Object.fromEntries(['openai','claude','grok','qwen','antigravity'].map(id=>[id,'connected']))});
        YAAM.listProviderModels=async name=>({ok:true,defaultModel:name+'-a',models:[{id:name+'-a',efforts:['low','medium','high']},{id:name+'-b',efforts:['low','high']}],efforts:['low','medium','high']});
        try {
          // The archive lists the subagents the parent marked completed and the user then archived.
          const resolution={source:'llm',summary:'The parent verified the review.',previousStatus:'waiting',resolvedAt:'2026-09-20T10:00:00.000Z'};
          d.chats[id]={id,title:id,provider,model:provider+'-a',effort:'low',permissionMode:'ask',dismissedSubagents:['owned-'+provider],messages:[{role:'user',content:'Test current conversation'},{role:'assistant',provider,status:'complete',content:'Parent response',subagents:[{id:'owned-'+provider,title:'Owned task '+provider,status:'completed',input:'Review this fixture',output:'Confirmed',resolution}]}]};
          YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
          const before=d.calls.length;fixture.input('/agents');await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.settle();
          if(provider!=='openai')await fixture.until(()=>d.calls.length===before+1);
          const dialog=document.querySelector('.chat-subagent-archive[open]');
          const state={calls:d.calls.length-before,archive:!!dialog,rows:dialog?[...dialog.querySelectorAll('.chat-subagent-archive-open')].map(item=>item.textContent):[],input:d.calls.at(-1)?.input,current:YAAMChat.active().id};
          if(dialog)dialog.querySelector('.chat-provider-close').click();
          if(provider!=='openai'){fixture.finish(before,'Native agent definitions');await fixture.until(()=>!YAAMChat.active().isRunning);}
          return state;
        } finally {YAAM.getSettingsSync=previous.settings;YAAM.listProviderModels=previous.catalog;}
      })()`);
      assert.equal(result.current,'slash-local-agents-'+provider);
      assert.equal(result.calls,provider==='openai'?0:1);assert.equal(result.archive,provider==='openai');
      // Each archived row shows its title and ID, never a status: all of them are completed.
      if(provider==='openai'){assert.equal(result.rows.length,1);assert.match(result.rows[0],/Owned task openai/);assert.match(result.rows[0],/owned-openai/);assert.doesNotMatch(result.rows[0],/Completed|Completato/);}
      else {assert.equal(result.input,'/agents');assert.deepEqual(result.rows,[]);}
    });
  }

  await test('local slash actions reject invalid selections and pass similar native commands unchanged', async () => {
    const result=await page(`(async()=>{
      const d=fixture.data,id='slash-local-invalid',previous={settings:YAAM.getSettingsSync,catalog:YAAM.listProviderModels};
      YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected'}});
      YAAM.listProviderModels=async()=>({ok:true,defaultModel:'openai-a',models:[{id:'openai-a',efforts:['low','medium','high']},{id:'openai-b',efforts:['low','high']}],efforts:['low','medium','high']});
      try {
        d.chats[id]={id,title:id,provider:'openai',model:'openai-a',effort:'low',permissionMode:'ask',messages:[]};
        YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
        const before=d.calls.length,invalid=[];
        for(const command of ['/model missing-model','/effort impossible']){
          fixture.input(command);await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.settle();await YAAMChat.flushPendingState();
          invalid.push({command,draft:document.getElementById('chat-input').value,model:document.getElementById('chat-model').value,saved:d.chats[id].composerState.draft.text,error:document.querySelector('#chat-thread .chat-error')?.textContent,calls:d.calls.length-before});
        }
        const passthrough=[];
        for(const command of ['/modeling','/agents extra','/permissions list','/model --help','/effort --help']){
          const index=d.calls.length;fixture.input(command);await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.until(()=>d.calls.length===index+1);
          passthrough.push({command,input:d.calls.at(-1).input,model:d.calls.at(-1).model,effort:d.calls.at(-1).effort});
          fixture.finish(index,'Native command processed');await fixture.until(()=>!YAAMChat.active().isRunning);
        }
        return {invalid,passthrough,errors:d.errors};
      } finally {YAAM.getSettingsSync=previous.settings;YAAM.listProviderModels=previous.catalog;}
    })()`);
    for(const item of result.invalid){assert.equal(item.draft,item.command);assert.equal(item.saved,item.command);assert.equal(item.model,'openai-a');assert.equal(item.calls,0);assert.match(item.error,/Unknown (model|effort)/);}
    assert.deepEqual(result.passthrough,['/modeling','/agents extra','/permissions list','/model --help','/effort --help'].map(command=>({command,input:command,model:'openai-a',effort:'low'})));
    assert.deepEqual(result.errors,[]);
  });

  await test('local slash actions Qwen reset aliases preserve the previous chat and selected permissions', async () => {
    const result=await page(`(async()=>{
      const d=fixture.data,previous={settings:YAAM.getSettingsSync,catalog:YAAM.listProviderModels},rows=[];
      YAAM.getSettingsSync=()=>({theme:'light',connectors:{openai:'connected',qwen:'connected'}});
      YAAM.listProviderModels=async name=>({ok:true,defaultModel:name+'-a',models:[{id:name+'-a',efforts:['low','medium','high']},{id:name+'-b',efforts:['low','high']}],efforts:['low','medium','high']});
      try{
        for(const command of ['/clear','/reset','/new']){
          const id='slash-qwen-reset-'+command.slice(1),messages=[{role:'user',content:'Keep the original decision'},{role:'assistant',provider:'qwen',status:'complete',content:'Decision recorded'}];
          d.chats[id]={id,title:id,provider:'qwen',model:'qwen-b',effort:'low',permissionMode:'qwen:auto-edit',messages};
          YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
          const before=d.calls.length;fixture.input(command);await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.until(()=>YAAMChat.active()?.id!==id&&!document.getElementById('chat-model').disabled);await YAAMChat.flushPendingState();
          const current=YAAMChat.active().chat;
          rows.push({command,beforeId:id,afterId:current.id,old:JSON.parse(JSON.stringify(d.chats[id])),newMessages:current.messages,newProvider:current.provider,newModel:document.getElementById('chat-model').value,newPermission:current.permissionMode,calls:d.calls.length-before,draft:document.getElementById('chat-input').value});
        }
        return rows;
      }finally{YAAM.getSettingsSync=previous.settings;YAAM.listProviderModels=previous.catalog;}
    })()`);
    for(const row of result){assert.notEqual(row.afterId,row.beforeId);assert.equal(row.calls,0);assert.equal(row.draft,'');assert.deepEqual(row.newMessages,[]);assert.equal(row.old.permissionMode,'qwen:auto-edit');assert.equal(row.old.messages[0].content,'Keep the original decision');assert.equal(row.old.messages[1].content,'Decision recorded');assert.equal(row.newProvider,'qwen',JSON.stringify(row));assert.equal(row.newModel,'qwen-b');assert.equal(row.newPermission,'qwen:auto-edit');}
  });

  for(const command of ['/compress','/compress-fast','/summarize'])await test(`local slash actions Qwen ${command} summarizes with the current selection`,async()=>{
    const result=await page(`(async()=>{
      const command=${JSON.stringify(command)},id='slash-qwen-'+command.slice(1),d=fixture.data,previous={settings:YAAM.getSettingsSync,catalog:YAAM.listProviderModels};
      YAAM.getSettingsSync=()=>({theme:'light',connectors:{qwen:'connected'}});
      YAAM.listProviderModels=async()=>({ok:true,defaultModel:'qwen-a',models:[{id:'qwen-a',efforts:['low','medium','high']},{id:'qwen-b',efforts:['low','high']}],efforts:['low','medium','high']});
      try{
        d.chats[id]={id,title:id,provider:'qwen',model:'qwen-a',effort:'medium',permissionMode:'qwen:default',messages:[{role:'user',content:'Project decisions and requirements. '.repeat(60)},{role:'assistant',provider:'qwen',status:'complete',content:'Confirmed project choices and next checks. '.repeat(60)}]};
        YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
        for(const text of ['/model qwen-b','/effort low']){fixture.input(text);await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.settle();fixture.click('#chat-provider-close');}
        const before=d.calls.length;fixture.input(command);await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.until(()=>d.calls.length===before+1);
        const payload=JSON.parse(JSON.stringify(d.calls.at(-1)));fixture.finish(before,'Project choices and remaining checks.');await fixture.until(()=>!YAAMChat.active().isRunning);await YAAMChat.flushPendingState();
        return {payload,draft:document.getElementById('chat-input').value,summary:YAAMChat.active().chat.compaction?.summary,history:d.chats[id].messages.length,errors:d.errors};
      }finally{YAAM.getSettingsSync=previous.settings;YAAM.listProviderModels=previous.catalog;}
    })()`);
    assert.equal(result.payload.mode,'compact');assert.equal(result.payload.provider,'qwen');assert.equal(result.payload.model,'qwen-b');assert.equal(result.payload.effort,'low');assert.equal(result.payload.permissionMode,'qwen:default');assert.equal(result.draft,'');assert.equal(result.summary,'Project choices and remaining checks.');assert.equal(result.history,2);assert.deepEqual(result.errors,[]);
  });

  await test('local slash actions Qwen compression rejects busy or empty chats without consuming the draft',async()=>{
    const result=await page(`(async()=>{
      const d=fixture.data,id='slash-qwen-compress-blocked',previous={settings:YAAM.getSettingsSync,catalog:YAAM.listProviderModels},abortsBefore=d.aborts.length;
      YAAM.getSettingsSync=()=>({theme:'light',connectors:{qwen:'connected'}});YAAM.listProviderModels=async()=>({ok:true,defaultModel:'qwen-a',models:[{id:'qwen-a',efforts:['low','medium','high']},{id:'qwen-b',efforts:['low','high']}],efforts:['low','medium','high']});
      try{
        d.chats[id]={id,title:id,provider:'qwen',model:'qwen-a',effort:'medium',permissionMode:'qwen:default',messages:[]};YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
        let index=d.calls.length;fixture.input('/compress');await fixture.until(()=>!document.getElementById('chat-send').disabled);fixture.click('#chat-send');await fixture.settle();
        const empty={draft:document.getElementById('chat-input').value,calls:d.calls.length-index,error:document.querySelector('#chat-thread .chat-error')?.textContent};
        fixture.input('Keep this response running');await fixture.settle();fixture.click('#chat-send');await fixture.until(()=>d.calls.length===index+1);
        fixture.input('/summarize');document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await fixture.settle();
        const busy={draft:document.getElementById('chat-input').value,calls:d.calls.length-index,error:[...document.querySelectorAll('#chat-thread .chat-error')].at(-1)?.textContent,queued:fixture.queued(),aborts:d.aborts.length-abortsBefore};
        fixture.finish(index,'Done');await fixture.until(()=>!YAAMChat.active().isRunning);return {empty,busy,errors:d.errors};
      }finally{YAAM.getSettingsSync=previous.settings;YAAM.listProviderModels=previous.catalog;}
    })()`);
    assert.equal(result.empty.draft,'/compress');assert.equal(result.empty.calls,0);assert.match(result.empty.error,/No messages to compact/);
    assert.equal(result.busy.draft,'/summarize');assert.equal(result.busy.calls,1);assert.match(result.busy.error,/Wait for the current response/);assert.deepEqual(result.busy.queued,[]);assert.equal(result.busy.aborts,0);assert.deepEqual(result.errors,[]);
  });

  await test('slash command suggestions come from the engine catalog and send the raw input', async () => {
    const result = await page(`(async () => {
      fixture.slashKey = key => document.getElementById('chat-input').dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
      await fixture.openMentionChat('chat-slash-controls');
      await fixture.until(() => document.getElementById('chat-model').value === 'claude-a');
      const before = fixture.data.calls.length;
      fixture.input('/');
      await fixture.until(() => document.querySelector('#chat-slash-list [role=option]'));
      const all = [...document.querySelectorAll('#chat-slash-list [role=option]')].map(node => ({
        usage: node.querySelector('.chat-mention-name').textContent,
        description: node.querySelector('.chat-mention-path').textContent,
      }));
      const heading = document.querySelector('#chat-slash-menu .chat-mention-heading').textContent;
      const open = !document.getElementById('chat-slash-menu').classList.contains('hidden');
      fixture.input('/doc');
      const filtered = [...document.querySelectorAll('#chat-slash-list [role=option]')].map(node => node.querySelector('.chat-mention-name').textContent);
      fixture.slashKey('Enter');
      const completed = {text:document.getElementById('chat-input').value, closed:document.getElementById('chat-slash-menu').classList.contains('hidden')};
      fixture.input('/unknown-skill');
      const empty = document.querySelector('#chat-slash-menu .chat-mention-empty')?.textContent;
      fixture.input('/plugins');
      fixture.slashKey('Enter');
      await fixture.until(() => fixture.data.calls.length === before + 1);
      const payload = fixture.data.calls.at(-1);
      return {all,heading,open,filtered,completed,empty,payload:{input:payload.input,prompt:String(payload.prompt||'')}};
    })()`);
    assert.equal(result.open, true);
    assert.equal(result.heading, 'Comandi');
    assert.deepEqual(result.all.map(item => item.usage), ['/doctor', '/mcp', '/attach <id>', '/plugin']);
    assert.equal(result.all[0].description, 'Check the health of your Claude Code installation.');
    assert.deepEqual(result.filtered, ['/doctor']);
    assert.deepEqual(result.completed, {text:'/doctor ', closed:true});
    assert.equal(result.empty, 'Nessun comando corrispondente');
    assert.equal(result.payload.input, '/plugins');
    assert.match(result.payload.prompt, /Continue this conversation/);
  });

  await test('slash copy and compact target the current conversation and retain typed focus', async () => {
    const result = await page(`(async () => {
      const session = {provider:'claude', model:'claude-a', sessionId:'session-for-compact'};
      await fixture.openMentionChat('chat-slash-native-controls', {providerSession:session,
        messages:[{role:'user', content:'Question'}, {role:'assistant', content:'Visible answer', status:'complete'}]});
      const before = fixture.data.calls.length, copied = fixture.data.codesCopied.length;
      fixture.enter('/copy');
      await fixture.until(() => fixture.data.codesCopied.length === copied + 1);
      fixture.enter("/compact preserve l'architettura");
      await fixture.until(() => fixture.data.calls.length === before + 1);
      const payload = fixture.data.calls[before];
      fixture.finish(before, '', {nativeCompaction:true,compactionCompleted:false,providerSession:session});
      await fixture.until(() => !YAAMChat.active().isRunning);
      const transcript = YAAMChat.active().chat.messages.at(-1).kind;
      fixture.enter('/compact --help');
      await fixture.until(() => fixture.data.calls.length === before + 2);
      const help = fixture.data.calls[before + 1];
      fixture.finish(before + 1, 'Usage: /compact [instructions]');
      await fixture.until(() => !YAAMChat.active().isRunning);
      return {copy:fixture.data.codesCopied.at(-1), mode:payload.mode, session:payload.providerSession,
        focus:payload.compactInstructions, transcript, help:help.input, compactedForHelp:help.mode === 'provider_compact'};
    })()`);
    assert.deepEqual(result, {copy:'Visible answer', mode:'provider_compact',
      session:{provider:'claude',model:'claude-a',sessionId:'session-for-compact'},
      focus:"preserve l'architettura", transcript:'provider_compact',help:'/compact --help',compactedForHelp:false});
  });

  await test('Antigravity slash compact summarizes the selected YAAM chat', async () => {
    const result = await page(`(async () => {
      const settings = YAAM.getSettingsSync, models = YAAM.listProviderModels;
      try {
        YAAM.getSettingsSync = () => ({theme:'light',connectors:{antigravity:'connected'}});
        YAAM.listProviderModels = async () => ({ok:true,defaultModel:'agy-a',models:[{id:'agy-a',efforts:[]}],efforts:[]});
        const id = 'slash-compact-antigravity';
        await fixture.openMentionChat(id, {provider:'antigravity',model:'agy-a',messages:[
          {role:'user',content:'Summarize the project decisions. '.repeat(40)},
          {role:'assistant',content:'The project will use a local cache. '.repeat(40),status:'complete'}]});
        await fixture.until(() => !document.getElementById('chat-YAAM-compact').disabled);
        const index = fixture.data.calls.length;
        fixture.enter('/compact');
        await fixture.until(() => fixture.data.calls.length === index + 1);
        const payload = fixture.data.calls[index];
        fixture.finish(index, 'Summary for the test chat.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return [payload.mode, payload.provider, payload.conversationId, YAAMChat.active().chat.compaction?.summary];
      } finally {
        YAAM.getSettingsSync = settings;
        YAAM.listProviderModels = models;
      }
    })()`);
    assert.deepEqual(result, ['compact', 'antigravity', 'slash-compact-antigravity', 'Summary for the test chat.']);
  });

  await test('slash aliases rename the open chat, select a directory and activate plan mode', async () => {
    const result = await page(`(async () => {
      const id = 'slash-claude-workspace';
      await fixture.openMentionChat(id, {identifier:{custom:'Workspace1'},messages:[{role:'user', content:'Workspace test'}]});
      await fixture.until(() => !document.getElementById('chat-model').disabled);
      const previous = YAAM.importChatFiles, calls = [], before = fixture.data.calls.length;
      try {
        YAAM.importChatFiles = async (paths, options) => {
          calls.push({paths, options});
          return [{kind:'folder', path:'/offline/A B', name:'A B'}];
        };
        fixture.enter('/name Example title');
        await fixture.until(() => fixture.data.chats[id].title === 'Example title');
        fixture.enter('/add-dir "/offline/A B"');
        await fixture.until(() => document.querySelector('#chat-attachments .chat-chip-name')?.textContent === 'A B');
        fixture.enter('/plan');
        await fixture.until(() => document.getElementById('chat-permission-mode').value === 'plan');
        fixture.enter('/continue');
        await fixture.until(() => document.activeElement?.classList.contains('chat-history-open'));
        return {title:fixture.data.chats[id].title, calls, modelTurns:fixture.data.calls.length-before};
      } finally { YAAM.importChatFiles = previous; }
    })()`);
    assert.deepEqual(result, {title:'Example title',calls:[{paths:['/offline/A B'],options:{directoryOnly:true}}],modelTurns:0});
  });

  await test('microphone picker lists system devices and transcribes into the prompt', async () => {
    const result = await page(`(async () => {
      localStorage.removeItem('YAAM.dictation.language');
      await fixture.openMentionChat('chat-mic-controls');
      fixture.input('Nota:');
      fixture.click('#chat-mic');
      await fixture.until(() => !document.getElementById('chat-mic-menu').classList.contains('hidden') && document.getElementById('chat-mic-device').options.length > 0);
      const picker = {
        gap: document.querySelector('#chat-mic-language').parentElement.getBoundingClientRect().top -
          document.querySelector('#chat-mic-device').parentElement.getBoundingClientRect().bottom,
        heading: document.querySelector('#chat-mic-menu .chat-provider-menu-header span').textContent,
        devices: [...document.getElementById('chat-mic-device').options].map(option => ({ value: option.value, label: option.textContent })),
        empty: document.getElementById('chat-mic-empty').classList.contains('hidden'),
        level: !document.getElementById('chat-mic-level').classList.contains('hidden'),
        levelLabel: document.getElementById('chat-mic-level').getAttribute('aria-label'),
        language: document.getElementById('chat-mic-language').value,
        languages: [...document.getElementById('chat-mic-language').options].map(option=>({value:option.value,label:option.textContent})),
      };
      fixture.click('#chat-mic-confirm');
      await fixture.until(() => document.getElementById('chat-mic').classList.contains('is-recording'));
      const recording = {
        closed: document.getElementById('chat-mic-menu').classList.contains('hidden'),
        label: document.getElementById('chat-mic').getAttribute('aria-label'),
        device: fixture.data.micConstraints?.audio?.deviceId?.exact,
      };
      fixture.click('#chat-mic');
      await fixture.until(() => !document.getElementById('chat-mic').classList.contains('is-recording') && document.getElementById('chat-input').value.includes('ciao'));
      return { picker, recording, text: document.getElementById('chat-input').value, transcribe: fixture.data.transcribeCalls.at(-1), idle: document.getElementById('chat-mic').getAttribute('aria-label') };
    })()`);
    assert.ok(result.picker.gap >= 6);
    assert.equal(result.picker.heading, 'Scegli un microfono');
    assert.deepEqual(result.picker.devices, [{ value: 'mic-usb', label: 'USB Microphone' }]);
    assert.equal(result.picker.language, 'it');
    assert.deepEqual(result.picker.languages, [{value:'auto',label:'Rileva automaticamente'},{value:'it',label:'Italiano'},{value:'en',label:'Inglese'}]);
    assert.equal(result.transcribe.language, 'it');
    assert.equal(result.picker.empty, true);
    assert.equal(result.picker.level, true);
    assert.ok(result.picker.levelLabel);
    assert.equal(result.recording.closed, true);
    assert.equal(result.recording.label, 'Interrompi registrazione');
    assert.equal(result.recording.device, 'mic-usb');
    assert.equal(result.text, 'Nota: ciao dal microfono');
    assert.ok(result.transcribe.bytes > 0);
    assert.equal(result.idle, 'Microfono');
  });

  await test('microphone language preference persists, preserves suffix text and works in English at 320 pixels', async () => {
    win.setContentSize(320, 720);
    try {
      const result = await page(`(async () => {
        const originalI18n=window.YAAM.getI18nSync;
        window.YAAM.getI18nSync=()=>({...originalI18n(),translations:{},language:'en'});
        window.dispatchEvent(new Event('YAAM:language-changed'));
        await fixture.openMentionChat('chat-mic-english');
        fixture.input('Before after');
        document.getElementById('chat-input').setSelectionRange(7,7);
        fixture.click('#chat-mic');
        await fixture.until(()=>document.getElementById('chat-mic-device').options.length>0);
        const select=document.getElementById('chat-mic-language');
        select.value='en';select.dispatchEvent(new Event('change',{bubbles:true}));
        const box=document.getElementById('chat-mic-menu').getBoundingClientRect();
        const label=document.querySelector('[for="chat-mic-language"] span').textContent;
        fixture.click('#chat-mic-confirm');
        await fixture.until(()=>document.getElementById('chat-mic').classList.contains('is-recording'));
        fixture.data.transcribeResult={ok:true,text:'spoken text'};
        const callsBeforeStop=fixture.data.transcribeCalls.length;
        await new Promise(resolve=>setTimeout(resolve,1200));
        const noCallsDuringRecording=fixture.data.transcribeCalls.length===callsBeforeStop;
        fixture.click('#chat-mic');
        await fixture.until(()=>document.getElementById('chat-input').value.includes('spoken text'));
        const text=document.getElementById('chat-input').value;
        fixture.click('#chat-mic');
        await fixture.until(()=>!document.getElementById('chat-mic-menu').classList.contains('hidden'));
        const remembered=document.getElementById('chat-mic-language').value;
        fixture.click('#chat-mic-cancel');
        window.YAAM.getI18nSync=originalI18n;window.dispatchEvent(new Event('YAAM:language-changed'));
        delete fixture.data.transcribeResult;
        return {text,remembered,label,noCallsDuringRecording,language:fixture.data.transcribeCalls.at(-1).language,
          inBounds:box.left>=0&&box.right<=innerWidth+1&&box.top>=0&&box.bottom<=innerHeight+1};
      })()`);
      assert.equal(result.text,'Before spoken text after');
      assert.equal(result.remembered,'en');
      assert.equal(result.language,'en');
      assert.equal(result.label,'Spoken language');
      assert.equal(result.noCallsDuringRecording,true);
      assert.equal(result.inBounds,true);
    } finally {win.setContentSize(1100,720);}
  });

  await test('microphone finalization keeps the originating draft while another chat opens', async () => {
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-mic-origin');fixture.input('Nota:');
      fixture.click('#chat-mic');await fixture.until(()=>document.getElementById('chat-mic-device').options.length>0);
      fixture.click('#chat-mic-confirm');await fixture.until(()=>document.getElementById('chat-mic').classList.contains('is-recording'));
      fixture.data.holdTranscription=true;
      const count=fixture.data.transcribeCalls.length;
      fixture.click('#chat-mic');await fixture.until(()=>fixture.data.transcribeCalls.length>count);
      const disabled=document.getElementById('chat-mic').disabled;
      const status=document.getElementById('chat-dictation-status').textContent;
      await fixture.openMentionChat('chat-mic-other');fixture.input('Altro testo');
      delete fixture.data.holdTranscription;fixture.data.releaseTranscription();
      await fixture.settle();await new Promise(resolve=>setTimeout(resolve,50));
      const other=document.getElementById('chat-input').value;
      fixture.click('[data-chat-id="chat-mic-origin"] .chat-history-open');await fixture.settle();
      await fixture.until(()=>document.getElementById('chat-input').value.includes('ciao'));
      return {disabled,status,other,original:document.getElementById('chat-input').value,calls:fixture.data.transcribeCalls.length-count};
    })()`);
    assert.equal(result.disabled,true);
    assert.equal(result.status,'Trascrizione audio…');
    assert.equal(result.other,'Altro testo');
    assert.equal(result.original,'Nota: ciao dal microfono');
    assert.equal(result.calls,1);
  });

  await test('microphone Send waits for a pending transcription before composing the message', async () => {
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-mic-send');fixture.input('Nota:');
      fixture.click('#chat-mic');await fixture.until(()=>document.getElementById('chat-mic-device').options.length>0);
      fixture.click('#chat-mic-confirm');await fixture.until(()=>document.getElementById('chat-mic').classList.contains('is-recording'));
      fixture.data.holdTranscription=true;
      const count=fixture.data.transcribeCalls.length;
      fixture.click('#chat-mic');await fixture.until(()=>fixture.data.transcribeCalls.length>count);
      const sends=fixture.data.calls.length;fixture.click('#chat-send');await fixture.settle();
      const waits=fixture.data.calls.length===sends;
      delete fixture.data.holdTranscription;fixture.data.releaseTranscription();
      await fixture.until(()=>fixture.data.calls.length>sends);
      const payload=fixture.data.calls.at(-1);
      fixture.finish(fixture.data.requests.length-1,'done');await fixture.settle();
      return {waits,text:payload.input,kb:payload.kb,calls:fixture.data.transcribeCalls.length-count};
    })()`);
    assert.equal(result.waits,true);
    assert.equal(result.text,'Nota: ciao dal microfono');
    assert.deepEqual(result.kb.filter(item=>item.name==='YAAM_audio_to_text'), [{kind:'mcp',server:'YAAM',name:'YAAM_audio_to_text',path:''}]);
    assert.equal(result.calls,1);
  });

  await test('native Undo and Redo preserve the typed query and the completed attachment tag', async () => {
    await page(`(async () => {
      await fixture.openMentionChat('chat-mention-undo');
      window.YAAM.chooseChatFiles = async () => [{name:'Rapporto delfini.pdf',path:'/offline/Rapporto delfini.pdf'}];
      fixture.click('#chat-attach'); await fixture.settle(); fixture.input(''); document.getElementById('chat-input').focus();
    })()`);
    await win.webContents.insertText('Leggi @Rapp');
    const before = await page(`(() => { fixture.mentionKey('Tab'); return document.getElementById('chat-input').value; })()`);
    win.webContents.undo();
    const after = await page(`(async () => { await fixture.settle(); return document.getElementById('chat-input').value; })()`);
    win.webContents.redo();
    const redone = await page(`(async () => { await fixture.settle(); return {text:document.getElementById('chat-input').value,marks:fixture.mentionMarks()}; })()`);
    assert.equal(before,'Leggi @Rapporto delfini.pdf '); assert.equal(after,'Leggi @Rapp');
    assert.deepEqual(redone,{text:before,marks:['@Rapporto delfini.pdf']});
  });

  const quoteCode='const mare = "blu";\nconsole.log(mare);';
  const quoteMessages=[
    {role:'user',content:'Una frase del messaggio utente da citare.',attachments:[]},
    {role:'assistant',status:'complete',content:'Prima **parte importante** e `codice_inline`.\n\n```js\n'+quoteCode+'\n```'},
  ];
  const asQuote=text=>text.split('\n').map(line=>'> '+line).join('\n')+'\n\n';
  await test('queued clarification waits for the quoted request to be saved and answered', async () => {
    const result = await page(`(async () => {
      await fixture.openMentionChat('queue-quote-start', {messages:${JSON.stringify(quoteMessages)}});
      await fixture.quoteMenu('.chat-msg--user .chat-bubble-text','messaggio utente');
      fixture.clickQuote();
      await fixture.until(() => fixture.quotes().length === 1);
      const start = fixture.data.calls.length, followups = fixture.data.followups.length;
      const save = YAAM.saveChat;
      let release;
      YAAM.saveChat = async chat => {
        if (!release && chat.messages.at(-1)?.status === 'running') await new Promise(resolve => { release = resolve; });
        return save(chat);
      };
      try {
        fixture.enter('Quoted request');
        await fixture.until(() => Boolean(release));
        fixture.enter('Urgent clarification');
        await fixture.settle();
        const before = [fixture.data.calls.length - start, fixture.data.followups.length - followups];
        release();
        await fixture.until(() => fixture.data.calls.length === start + 1);
        fixture.finish(start, 'Quoted answer');
        await fixture.until(() => fixture.data.calls.length === start + 2);
        const reconstructed = fixture.data.calls[start+1].prompt.includes('Quoted answer');
        fixture.finish(start+1, 'Clarification answered');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return {before, reconstructed, calls: fixture.data.calls.length - start, followups: fixture.data.followups.length - followups};
      } finally { release?.(); YAAM.saveChat = save; }
    })()`);
    assert.deepEqual(result, {before:[0,0], reconstructed:true, calls:2, followups:0});
  });

  await test('linked quotes during a running tool preserve selected live and earlier messages', async () => {
    const result = await page(`(async()=>{
      await fixture.openMentionChat('chat-quote-running',{messages:${JSON.stringify(quoteMessages)}});
      const index=fixture.data.calls.length;
      fixture.enter('Avvia una verifica');await fixture.until(()=>fixture.data.calls.length===index+1);
      const transcript='Prima **parte importante** e dettagli.\\n\\n<<<YAAM_TOOL:Verifica>>>\\nControllo in corso';
      fixture.emit(index,transcript);await fixture.settle();
      const checks=[];
      for(const [selector,text] of [
        ['.chat-msg--user .chat-bubble-text','messaggio utente'],
        ['.chat-msg--assistant .markdown-body p','parte importante e codice_inline'],
        ['.chat-msg--assistant:last-child [data-chat-output-key="md:0"] p','parte importante e dettagli.']
      ]) {
        await fixture.quoteMenu(selector,text);fixture.clickQuote();await fixture.settle();
        checks.push({text,quotes:fixture.quotes(),error:document.querySelector('.chat-error')?.textContent});
      }
      fixture.finish(index,undefined,{output:'Prima parte importante e dettagli.'});
      await fixture.until(()=>!YAAMChat.active().isRunning);
      await YAAMChat.flushPendingState();
      return {checks,chat:fixture.data.chats['chat-quote-running']};
    })()`);
    result.checks.forEach((check,index)=>{
      assert.equal(check.error,undefined,JSON.stringify(check));
      assert.equal(check.quotes[index],'"'+check.text+'"');
      assert.equal(chatQuotes.resolve(result.chat.composerState.draft.quotes[index],result.chat),check.text);
    });
  });

  await test('linked quotes span visible answer blocks around hidden tools while running', async () => {
    const result = await page(`(async()=>{
      await fixture.openMentionChat('chat-quote-live-blocks');
      const index=fixture.data.calls.length;fixture.enter('Verifica');await fixture.until(()=>fixture.data.calls.length===index+1);
      const transcript='Primo **passaggio**.\\n\\n<<<YAAM_TOOL:Verifica>>>\\nDettagli non selezionati\\n<<<END_YAAM_TOOL>>>\\n\\nSecondo passaggio.\\n\\n<<<YAAM_TOOL:Attesa>>>\\nOperazione in corso';
      fixture.emit(index,transcript);await fixture.settle();
      const bubble=document.querySelector('.chat-bubble-assistant');
      const first=bubble.querySelector('[data-chat-output-key="md:0"] p');
      const last=bubble.querySelector('[data-chat-output-key="md:1"] p');
      const range=document.createRange();range.setStartBefore(first);range.setEndAfter(last);
      getSelection().removeAllRanges();getSelection().addRange(range);
      first.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
      fixture.clickQuote();await fixture.settle();
      const preview=fixture.quotes(),error=document.querySelector('.chat-error')?.textContent;
      fixture.finish(index,undefined,{output:'Secondo passaggio.'});await fixture.until(()=>!YAAMChat.active().isRunning);
      await YAAMChat.flushPendingState();
      const chat=JSON.parse(JSON.stringify(fixture.data.chats['chat-quote-live-blocks']));
      const originalSave=window.YAAM.saveChat;
      window.YAAM.saveChat=async value=>{
        const saved=await window.YAAMRenderingFixture.persistChat(value);
        return saved.ok?originalSave(value):saved;
      };
      try {
        const next=fixture.data.calls.length;fixture.enter('Confronta i passaggi');await fixture.until(()=>fixture.data.calls.length===next+1);
        const request=fixture.currentRequest(next);
        fixture.finish(next,'Passaggi ricevuti');await fixture.until(()=>!YAAMChat.active().isRunning);
        await YAAMChat.flushPendingState();
        const disk=await window.YAAMRenderingFixture.loadChat('chat-quote-live-blocks');
        return {preview,error,chat,request,disk:disk.chat};
      } finally {window.YAAM.saveChat=originalSave;}
    })()`);
    assert.equal(result.error,undefined);
    assert.deepEqual(result.preview,['"Primo passaggio.\n\nSecondo passaggio."']);
    assert.equal(chatQuotes.resolve(result.chat.composerState.draft.quotes[0],result.chat),'Primo passaggio.\n\nSecondo passaggio.');
    const sent=result.disk.messages.filter(message=>message.role==='user').at(-1);
    assert.deepEqual(result.request.quotes,sent.quotes);
    assert.equal(sent.content,'Confronta i passaggi');
    assert.equal(chatQuotes.resolve(sent.quotes[0],result.disk),'Primo passaggio.\n\nSecondo passaggio.');
    assert.ok(JSON.stringify(sent.quotes).length<600);
  });

  await test('linked quotes keep the selected occurrence when a running turn finishes with the menu open', async () => {
    const result = await page(`(async()=>{
      await fixture.openMentionChat('chat-quote-live-menu');
      const index=fixture.data.calls.length;fixture.enter('Verifica');await fixture.until(()=>fixture.data.calls.length===index+1);
      const transcript='Frase ripetuta.\\n\\n<<<YAAM_TOOL:Frase ripetuta.>>>\\nFrase ripetuta.\\n<<<END_YAAM_TOOL>>>\\n\\nFrase **ripetuta**.\\n\\n<<<YAAM_TOOL:Attesa>>>\\nOperazione in corso';
      fixture.emit(index,transcript);await fixture.settle();
      const selector='[data-chat-output-key="md:1"] p';
      const menu=await fixture.quoteMenu(selector,'Frase ripetuta.');
      const wrapper=document.querySelector(selector).closest('.chat-msg');
      fixture.emit(index,'\\n<<<END_YAAM_TOOL>>>\\n\\nConclusione.');
      fixture.finish(index,undefined,{output:'Conclusione.'});await fixture.until(()=>!YAAMChat.active().isRunning);
      const replaced=!wrapper.isConnected;
      fixture.clickQuote();await fixture.settle();await YAAMChat.flushPendingState();
      return {menu,replaced,preview:fixture.quotes(),error:document.querySelector('.chat-error')?.textContent,
        chat:fixture.data.chats['chat-quote-live-menu']};
    })()`);
    assert.equal(result.menu.visible,true);assert.equal(result.replaced,true);
    assert.equal(result.error,undefined);assert.deepEqual(result.preview,['"Frase ripetuta."']);
    const ref=result.chat.composerState.draft.quotes[0],source=result.chat.messages.find(message=>message.role==='assistant');
    assert.equal(ref.field,'content');assert.equal(ref.parts[0].start,source.content.indexOf('Frase **ripetuta**.'));
    assert.equal(chatQuotes.resolve(ref,result.chat),'Frase ripetuta.');
  });

  await test('linked quotes select code inside an unfinished tool without matching earlier output', async () => {
    const result = await page(`(async()=>{
      await fixture.openMentionChat('chat-quote-live-tool');
      const index=fixture.data.calls.length;fixture.enter('Verifica');await fixture.until(()=>fixture.data.calls.length===index+1);
      const transcript='status_code = 200\\n\\n<<<YAAM_TOOL:Controllo>>>\\n\\x60\\x60\\x60py\\nstatus_code = 200';
      fixture.emit(index,transcript);await fixture.settle();
      document.querySelector('.chat-activity').open=true;document.querySelector('.execution-tool').open=true;await fixture.settle();
      await fixture.quoteMenu('.execution-tool pre code','status_code = 200');fixture.clickQuote();await fixture.settle();
      const preview=fixture.quotes(),error=document.querySelector('.chat-error')?.textContent;
      fixture.emit(index,'\\n\\x60\\x60\\x60\\n<<<END_YAAM_TOOL>>>\\nVerificato.');
      fixture.finish(index,undefined,{output:'Verificato.'});await fixture.until(()=>!YAAMChat.active().isRunning);
      await YAAMChat.flushPendingState();return {preview,error,chat:fixture.data.chats['chat-quote-live-tool']};
    })()`);
    assert.equal(result.error,undefined);assert.deepEqual(result.preview,['"status_code = 200"']);
    const ref=result.chat.composerState.draft.quotes[0],source=result.chat.messages.find(message=>message.role==='assistant');
    assert.equal(ref.parts[0].start,source.content.lastIndexOf('status_code = 200'));
    assert.equal(chatQuotes.resolve(ref,result.chat),'status_code = 200');
  });

  await test('selected user, formatted assistant and multiline code text can be quoted without sending or losing a draft',async()=>{
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-quote-controls',{messages:${JSON.stringify(quoteMessages)}});
      window.YAAM.chooseChatFiles=async()=>[{name:'Rapporto delfini.pdf',path:'/offline/Rapporto delfini.pdf'}];fixture.click('#chat-attach');await fixture.settle();fixture.selectEffort(2);fixture.input('Bozza con @Rapporto delfini.pdf');
      const input=document.getElementById('chat-input'),before=fixture.data.calls.length,menus=[];
      menus.push(await fixture.quoteMenu('.chat-msg--user .chat-bubble-text','messaggio utente'));fixture.clickQuote();await fixture.settle();
      menus.push(await fixture.quoteMenu('.chat-msg--assistant .markdown-body p','parte importante e codice_inline'));fixture.clickQuote();await fixture.settle();
      const originalI18n=window.YAAM.getI18nSync;window.YAAM.getI18nSync=()=>({translations:{},language:'en',languages:[]});
      menus.push(await fixture.quoteMenu('.chat-msg--assistant pre code'));fixture.clickQuote();window.YAAM.getI18nSync=originalI18n;await fixture.settle();
      const draft={value:input.value,quotes:fixture.quotes(),focused:document.activeElement===input,caret:[input.selectionStart,input.selectionEnd],files:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent),effort:document.getElementById('chat-effort').getAttribute('aria-valuetext'),marks:fixture.mentionMarks(),calls:fixture.data.calls.length-before,queued:fixture.queued().length};
      fixture.click('#chat-new');await fixture.settle();fixture.click('[data-chat-id="chat-quote-controls"] .chat-history-open');await fixture.settle();
      const restored={value:input.value,quotes:fixture.quotes(),files:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent),effort:document.getElementById('chat-effort').getAttribute('aria-valuetext')};
      getSelection().removeAllRanges();document.querySelector('.chat-msg--user .chat-bubble-text').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:0,clientY:0}));const noSelection=!fixture.quoteVisible();
      await fixture.quoteMenu('.chat-msg--user .chat-bubble-text','messaggio utente');document.getElementById('nav-chat').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:40,clientY:40}));const outside=!fixture.quoteVisible();
      await fixture.quoteMenu('.chat-msg--assistant .markdown-body p','parte importante');const beforeStale=JSON.stringify([input.value,fixture.quotes()]);document.querySelector('.chat-msg--assistant').remove();fixture.clickQuote();await fixture.settle();const stale=JSON.stringify([input.value,fixture.quotes()])===beforeStale;
      getSelection().removeAllRanges();const requestIndex=fixture.data.calls.length;fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===requestIndex+1);const request=fixture.currentRequest(requestIndex),payload=fixture.data.calls[requestIndex];fixture.finish(requestIndex,'Citazione ricevuta.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {menus,draft,restored,noSelection,outside,stale,request,effort:payload.effort,cleared:fixture.quotes(),sources:fixture.data.chats['chat-quote-controls'],saved:fixture.data.chats['chat-quote-controls'].messages.filter(message=>message.role==='user').at(-1)};
    })()`);
    const editable='Bozza con @Rapporto delfini.pdf',quotes=['messaggio utente','parte importante e codice_inline',quoteCode],visible=quotes.map(text=>'"'+text+'"');
    assert.deepEqual(result.menus.map(item=>item.selected),['messaggio utente','parte importante e codice_inline',quoteCode]);assert.deepEqual(result.menus.map(item=>item.label),['Cita','Cita','Quote']);for(const menu of result.menus){assert.equal(menu.role,'menuitem');assert.equal(menu.visible,true);assert.equal(menu.bounded,true)}
    assert.equal(result.draft.value,editable);assert.deepEqual(result.draft.quotes,visible);assert.equal(result.draft.focused,true);assert.deepEqual(result.draft.caret,[editable.length,editable.length]);assert.deepEqual(result.draft.files,['Rapporto delfini.pdf']);assert.equal(result.draft.effort,'high');assert.deepEqual(result.draft.marks,['@Rapporto delfini.pdf']);assert.equal(result.draft.calls,0);assert.equal(result.draft.queued,0);
    assert.deepEqual(result.restored,{value:editable,quotes:visible,files:['Rapporto delfini.pdf'],effort:'high'});assert.equal(result.noSelection,true);assert.equal(result.outside,true);assert.equal(result.stale,true);
    // The model receives an attachment tag as the attachment's full path.
    assert.equal(result.request.content,editable.replace('@Rapporto delfini.pdf','`/offline/Rapporto delfini.pdf`'));assert.deepEqual(result.request.attachments,[{name:'Rapporto delfini.pdf',path:'/offline/Rapporto delfini.pdf'}]);assert.equal(result.effort,'high');
    assert.deepEqual(result.cleared,[]);assert.equal(result.saved.content,editable);assert.equal(result.saved.promptText,editable);
    assert.ok(result.saved.quotes.every(chatQuotes.isReference));assert.deepEqual(result.request.quotes,result.saved.quotes);
    assert.deepEqual(result.saved.quotes.map(ref=>chatQuotes.resolve(ref,result.sources)),quotes);
  });

  await test('composer quotes remain immutable through native editing, undo, redo and paste and are removable only as whole blocks',async()=>{
    await page(`(async()=>{await fixture.openMentionChat('chat-quote-undo',{messages:${JSON.stringify(quoteMessages)}});fixture.input('');document.getElementById('chat-input').focus()})()`);
    await win.webContents.insertText('Bozza nativa.');
    const inserted=await page(`(async()=>{await fixture.quoteMenu('.chat-msg--assistant pre code');fixture.clickQuote();await fixture.settle();return {text:document.getElementById('chat-input').value,quotes:fixture.quotes()}})()`);
    win.webContents.undo();
    const undone=await page(`(async()=>{await fixture.settle();return {text:document.getElementById('chat-input').value,quotes:fixture.quotes()}})()`);
    win.webContents.redo();
    const redone=await page(`(async()=>{await fixture.settle();return {text:document.getElementById('chat-input').value,quotes:fixture.quotes()}})()`);
    assert.deepEqual(inserted,{text:'Bozza nativa.',quotes:['"'+quoteCode+'"']});assert.deepEqual(undone,{text:'',quotes:inserted.quotes});assert.deepEqual(redone,inserted);
    const snapshot=await page(`(async()=>{
      const before=fixture.data.calls.length;await fixture.quoteMenu('.chat-msg--assistant .markdown-body p','parte importante');
      document.querySelector('.chat-msg--assistant .chat-bubble').innerHTML='<p>Risposta aggiornata durante lo streaming.</p>';
      fixture.clickQuote();await fixture.settle();
      const input=document.getElementById('chat-input'),quote=document.querySelector('.chat-composer-quote-text');
      const range=document.createRange();range.selectNodeContents(quote);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
      const editingResult=document.execCommand('insertText',false,'NON MODIFICARE LA CITAZIONE');selection.removeAllRanges();
      input.focus();input.setSelectionRange(0,input.value.length);document.execCommand('insertText',false,'Testo incollato soltanto nel prompt.');await fixture.settle();
      const beforeDelete={text:input.value,quotes:fixture.quotes(),editable:quote.isContentEditable,inputs:document.getElementById('chat-quotes').querySelectorAll('input,textarea,[contenteditable="true"]').length,editingResult};
      document.querySelector('.chat-composer-quote-remove').click();await fixture.settle();const removed={text:input.value,quotes:fixture.quotes(),focused:document.activeElement===input};
      document.querySelector('.chat-composer-quote-remove').click();await fixture.settle();return {beforeDelete,removed,empty:fixture.quotes(),hidden:document.getElementById('chat-quotes').classList.contains('hidden')||document.getElementById('chat-quotes').hidden,calls:fixture.data.calls.length-before};
    })()`);
    assert.deepEqual(snapshot.beforeDelete.quotes,['"'+quoteCode+'"','"parte importante"']);assert.equal(snapshot.beforeDelete.text,'Testo incollato soltanto nel prompt.');assert.equal(snapshot.beforeDelete.editable,false);assert.equal(snapshot.beforeDelete.inputs,0);assert.equal(snapshot.beforeDelete.editingResult,false);
    assert.deepEqual(snapshot.removed,{text:snapshot.beforeDelete.text,quotes:['"parte importante"'],focused:true});assert.deepEqual(snapshot.empty,[]);assert.equal(snapshot.hidden,true);assert.equal(snapshot.calls,0);
  });

  await test('quoted queue edits preserve immutable blocks and attachments and restore the unrelated draft after cancel and save',async()=>{
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-quote-queue',{messages:${JSON.stringify(quoteMessages)}});
      const index=fixture.data.calls.length;fixture.enter('Richiesta attiva.');await fixture.until(()=>fixture.data.calls.length===index+1);
      window.YAAM.chooseChatFiles=async()=>[{name:'Rapporto delfini.pdf',path:'/offline/Rapporto delfini.pdf'}];fixture.click('#chat-attach');await fixture.settle();fixture.input('Richiesta in coda @Rapporto delfini.pdf');window.YAAMChat.composeQuote('Citazione originale della coda');await fixture.settle();fixture.click('#chat-enqueue');await fixture.settle();const queued=fixture.queued()[0];
      window.YAAM.chooseChatFiles=async()=>[{name:'Bozza.txt',path:'/offline/Bozza.txt'}];fixture.click('#chat-attach');await fixture.settle();fixture.selectEffort(2);fixture.input('Bozza da ripristinare.');window.YAAMChat.composeQuote('Citazione della bozza');
      const snapshot=()=>({text:document.getElementById('chat-input').value,quotes:fixture.quotes(),files:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent),effort:document.getElementById('chat-effort').getAttribute('aria-valuetext')});
      const originalDraft=snapshot();fixture.queueAction(queued,'edit');await fixture.settle();const firstEdit=snapshot();document.querySelector('.chat-composer-quote-remove').click();fixture.input('Modifica annullata');fixture.click('#chat-queue-edit-cancel');await fixture.settle();const canceled=snapshot();
      fixture.queueAction(queued,'edit');await fixture.settle();await fixture.quoteMenu('.chat-msg--assistant .markdown-body p','parte importante');fixture.clickQuote();await fixture.settle();
      const edited={...snapshot(),calls:fixture.data.calls.length-index,marks:fixture.mentionMarks()};
      fixture.click('#chat-enqueue');await fixture.settle();const restored=snapshot();
      fixture.finish(index,'Richiesta conclusa.');await fixture.until(()=>fixture.data.calls.length===index+2);const request=fixture.currentRequest(index+1);fixture.finish(index+1,'Citazione elaborata.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      const saved=fixture.data.chats['chat-quote-queue'].messages.filter(message=>message.role==='user').at(-1);
      return {originalDraft,firstEdit,canceled,edited,restored,request,saved,sources:fixture.data.chats['chat-quote-queue']};
    })()`);
    assert.deepEqual(result.firstEdit.quotes,['"Citazione originale della coda"']);assert.equal(result.firstEdit.text,'Richiesta in coda @Rapporto delfini.pdf');assert.deepEqual(result.canceled,result.originalDraft);
    assert.equal(result.edited.text,result.firstEdit.text);assert.deepEqual(result.edited.quotes,['"Citazione originale della coda"','"parte importante"']);assert.deepEqual(result.edited.files,['Rapporto delfini.pdf']);assert.equal(result.edited.calls,1);assert.deepEqual(result.edited.marks,['@Rapporto delfini.pdf']);
    assert.deepEqual(result.restored,result.originalDraft);assert.deepEqual(result.restored,{text:'Bozza da ripristinare.',quotes:['"Citazione della bozza"'],files:['Bozza.txt'],effort:result.originalDraft.effort});
    assert.equal(result.request.content,result.edited.text.replace('@Rapporto delfini.pdf','`/offline/Rapporto delfini.pdf`'));assert.deepEqual(result.request.attachments,[{name:'Rapporto delfini.pdf',path:'/offline/Rapporto delfini.pdf'}]);
    assert.equal(result.request.quotes[0],'Citazione originale della coda');
    assert.equal(result.saved.quotes[0],'Citazione originale della coda');assert.ok(chatQuotes.isReference(result.saved.quotes[1]));assert.equal(chatQuotes.resolve(result.saved.quotes[1],result.sources),'parte importante');assert.equal(result.saved.promptText,result.edited.text);
  });

  await test('multiple long immutable quotes scroll above a narrow composer and remain readable in light and dark themes',async()=>{
    win.setContentSize(1000,600);
    try {
      const result=await page(`(async()=>{
        document.documentElement.style.setProperty('--project-sidebar-width','1000px');document.documentElement.style.setProperty('--chat-history-width','1000px');
        await fixture.openMentionChat('chat-quote-layout');window.YAAM.chooseChatFiles=async()=>[{name:'Rapporto delfini.pdf',path:'/offline/Rapporto delfini.pdf'}];fixture.click('#chat-attach');await fixture.settle();fixture.input('Prima della citazione @Rapporto delfini.pdf');
        const lines=Array.from({length:10},(_,i)=>'Riga '+i+' molto lunga con @Rapporto delfini.pdf e contenuto selezionato da confrontare senza alterare il testo.');window.YAAMChat.composeQuote(lines.join('\\n'));window.YAAMChat.composeQuote('Seconda citazione '+ 'contenuto lungo '.repeat(80));await fixture.settle();
        const input=document.getElementById('chat-input'),mirror=document.querySelector('.chat-input-mirror'),quotes=document.getElementById('chat-quotes'),composer=document.querySelector('.chat-composer');
        const attachments = document.getElementById('chat-attachments');
        quotes.scrollTop=quotes.scrollHeight;await fixture.settle();
        const rect=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}},inputStyle=getComputedStyle(input),mirrorStyle=getComputedStyle(mirror);
        return {attachments:rect(attachments),text:input.value,mirror:mirror.textContent,quotes:fixture.quotes(),marks:mirror.querySelectorAll('.chat-mention').length,italic:[...quotes.querySelectorAll('.chat-composer-quote-text')].every(node=>getComputedStyle(node).fontStyle==='italic'),editable:[...quotes.querySelectorAll('.chat-composer-quote-text')].some(node=>node.isContentEditable),scroll:quotes.scrollTop,quoteHeight:quotes.clientHeight,quoteScrollHeight:quotes.scrollHeight,quoteRect:rect(quotes),inputRect:rect(input),composerRect:rect(composer),sendRect:rect(document.getElementById('chat-send')),remove:[...quotes.querySelectorAll('.chat-composer-quote-remove')].map(rect),view:rect(document.getElementById('chat-view')),typography:['fontFamily','fontSize','fontWeight','lineHeight','paddingTop','paddingRight','paddingBottom','paddingLeft','whiteSpace','overflowWrap'].map(key=>[key,inputStyle[key],mirrorStyle[key]]),overflow:document.getElementById('chat-view').scrollWidth>document.getElementById('chat-view').clientWidth+1};
      })()`);
      assert.equal(result.text,'Prima della citazione @Rapporto delfini.pdf');assert.equal(result.mirror,result.text+'\n');assert.equal(result.quotes.length,2);assert.ok(result.quotes.every(text=>text.startsWith('"')&&text.endsWith('"')));assert.equal(result.marks,1);assert.equal(result.italic,true);assert.equal(result.editable,false);assert.ok(result.scroll>0);assert.ok(result.quoteScrollHeight>result.quoteHeight);assert.equal(result.overflow,false);
      assert.ok(result.quoteRect.bottom<=result.inputRect.top+1);assert.ok(result.inputRect.bottom<=result.sendRect.top+1);assert.ok(result.composerRect.left>=result.view.left-1&&result.composerRect.right<=result.view.right+1);for(const rect of result.remove)assert.ok(rect.right<=result.quoteRect.right+1);for(const [key,input,mirror] of result.typography)assert.equal(mirror,input,key);
      assert.ok(result.attachments.height > 0);
      assert.ok(result.quoteRect.bottom <= result.attachments.top + 1, 'quotes above visible attachments');
      assert.ok(result.attachments.bottom <= result.inputRect.top + 1);
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-quote-composer-preview.png'),(await win.webContents.capturePage()).toPNG());
      const dark=await page(`(async()=>{document.documentElement.setAttribute('data-theme','dark');await fixture.settle();return [...document.querySelectorAll('.chat-composer-quote-text')].map(node=>({color:getComputedStyle(node).color,background:getComputedStyle(node.closest('.chat-composer-quote')).backgroundColor,italic:getComputedStyle(node).fontStyle,text:node.textContent}))})()`);
      assert.deepEqual(dark.map(item=>item.text),result.quotes);for(const item of dark){assert.equal(item.italic,'italic');assert.notEqual(item.color,item.background);}
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-quote-composer-dark-preview.png'),(await win.webContents.capturePage()).toPNG());
    } finally {
      await page(`document.documentElement.setAttribute('data-theme','light');getSelection().removeAllRanges();document.documentElement.style.setProperty('--project-sidebar-width','240px');document.documentElement.style.setProperty('--chat-history-width','256px');fixture.click('#chat-new')`);
      win.setContentSize(1100,720);
    }
  });

  await test('a quote-only prompt sends its original text and clears the immutable composer block',async()=>{
    const quoted='Solo questa citazione.\nSeconda riga con "virgolette".';
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-quote-only');const index=fixture.data.calls.length;window.YAAMChat.composeQuote(${JSON.stringify(quoted)});await fixture.settle();
      const before={text:document.getElementById('chat-input').value,quotes:fixture.quotes(),enabled:!document.getElementById('chat-send').disabled};fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===index+1);const request=fixture.currentRequest(index),after=fixture.quotes();fixture.finish(index,'Ricevuto.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {before,request,after,saved:fixture.data.chats['chat-quote-only'].messages.find(message=>message.role==='user')};
    })()`);
    assert.deepEqual(result.before,{text:'',quotes:['"'+quoted+'"'],enabled:true});assert.equal(result.request.content,asQuote(quoted).trim());assert.deepEqual(result.after,[]);assert.deepEqual(result.saved.quotes,[quoted]);assert.equal(result.saved.promptText,'');
  });

  await test('Quote links repeated words in a sent user prompt to that prompt, independently of its quote', async () => {
    const chatId = 'chat-quote-repeated-prompt';
    const excerpt = 'parole ripetute';
    const message = { id: 'original', role: 'assistant', content: excerpt, status: 'complete' };
    const ref = chatQuotes.create(message, chatId, excerpt);
    const prompt = 'Spiega queste parole ripetute.';
    const reply = { id: 'reply', role: 'user', content: prompt, promptText: prompt, quotes: [ref] };
    const result = await page(`(async () => {
      await fixture.openMentionChat(${JSON.stringify(chatId)}, { messages: ${JSON.stringify([message, reply])} });
      await fixture.quoteMenu('.chat-bubble-text--quoted > div:last-child', ${JSON.stringify(excerpt)});
      fixture.clickQuote(); await fixture.settle();
      const preview = fixture.quotes();
      if (!preview.length) return { preview };
      const turn = fixture.data.calls.length;
      fixture.enter('Analizza la selezione.');
      await fixture.until(() => fixture.data.calls.length > turn);
      const request = fixture.currentRequest(turn);
      fixture.finish(turn, 'Fine.');
      await fixture.until(() => !YAAMChat.active().isRunning);
      return { preview, ref: request.quotes[0] };
    })()`);
    assert.deepEqual(result.preview, ['"' + excerpt + '"']);
    assert.equal(result.ref.messageId, reply.id);
    assert.equal(result.ref.field, 'promptText');
    assert.deepEqual(result.ref.parts, [{ start: prompt.indexOf(excerpt), end: prompt.indexOf(excerpt) + excerpt.length }]);
  });

  await test('Quote retains the exact last 9999 of 10000 repeated characters on disk and in the prompt', async () => {
    const id = 'chat-overlapping-quote';
    const result = await page(`(async () => {
      const content = 'x'.repeat(10000), id = ${JSON.stringify(id)};
      await fixture.openMentionChat(id, {messages:[{id:'source', role:'user', content}]});
      const fold = document.querySelector('.chat-msg--user .chat-message-fold');
      if (fold) { fold.open = true; await fixture.settle(); }
      await fixture.quoteMenu('.chat-msg--user .chat-bubble-text', content.slice(1), 1);
      fixture.clickQuote(); await fixture.settle();
      const index = fixture.data.calls.length;
      fixture.enter('Verifica la selezione.');
      await fixture.until(() => fixture.data.calls.length > index);
      const request = fixture.currentRequest(index), prompt = fixture.data.calls[index].prompt;
      fixture.finish(index, 'Fine.'); await fixture.until(() => !YAAMChat.active().isRunning);
      await YAAMChat.flushPendingState();
      const saved = await YAAMRenderingFixture.persistChat(fixture.data.chats[id]);
      return {request, prompt, saved:saved.ok};
    })()`);
    assert.equal(result.saved, true);
    const transcript = fs.readFileSync(chatFile(linkedChatFolder, id), 'utf8');
    const chat = JSON.parse(transcript);
    const selected = 'x'.repeat(9999);
    const [ref] = result.request.quotes;
    assert.deepEqual(chat.messages.find(m => m.quotes?.length).quotes, [ref]);
    assert.deepEqual(ref.parts, [{ start: 1, end: 10000 }]);
    assert.equal(chatQuotes.resolve(ref, chat), selected);
    assert.equal(transcript.split(selected).length - 1, 1);
    assert.equal(result.prompt.split(selected).length - 1, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(result.request)) < 600);
  });

  await test('linked quotations survive disk reload, send alone and lose deleted sources without copying long text', async () => {
    const longQuote = ('PASSAGGIO_LUNGO_UNICO ' + 'parole da consultare su richiesta '.repeat(1500)).trimEnd();
    const id = 'chat-linked-disk';
    const result = await page(`(async()=>{
      const id=${JSON.stringify(id)},longQuote=${JSON.stringify(longQuote)};
      await fixture.openMentionChat(id,{messages:[{role:'assistant',status:'complete',content:longQuote}]});
      const originalSave=window.YAAM.saveChat,originalLoad=window.YAAM.loadChat;
      window.YAAM.saveChat=async chat=>{
        if(chat.id===id){const result=await window.YAAMRenderingFixture.persistChat(chat);if(!result.ok)return result;}
        return originalSave(chat);
      };
      window.YAAM.loadChat=chatId=>chatId===id?window.YAAMRenderingFixture.loadChat(chatId):originalLoad(chatId);
      try {
        const expandSource = async () => {
          const fold = document.querySelector('.chat-msg--assistant .chat-message-fold');
          if (fold && !fold.open) { fold.open = true; await fixture.settle(); }
        };
        await expandSource();
        fixture.input('Esamina il passaggio citato.');
        await fixture.quoteMenu('.chat-msg--assistant .markdown-body p');fixture.clickQuote();await fixture.settle();
        const preview=fixture.quotes();
        const index=fixture.data.calls.length;fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===index+1).catch(error=>{throw Error('First linked dispatch: '+error.message+'; '+document.querySelector('.chat-error')?.textContent);});
        const request=fixture.currentRequest(index),prompt=fixture.data.calls[index].prompt;
        fixture.finish(index,'Passaggio ricevuto.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
        const user=[...document.querySelectorAll('.chat-msg--user')].at(-1),block=user.querySelector('.chat-message-quote-text');
        const sent={text:block?.textContent,italic:block&&getComputedStyle(block).fontStyle,first:user.querySelector('.chat-bubble-text').firstElementChild?.className};
        fixture.click('#chat-new');await fixture.settle();fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.settle();
        const restored=[...document.querySelectorAll('.chat-message-quote-text')].map(node=>node.textContent);
        await expandSource();
        await fixture.quoteMenu('.chat-msg--assistant .markdown-body p',longQuote);fixture.clickQuote();await fixture.settle();
        const alone=fixture.data.calls.length;fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===alone+1).catch(error=>{throw Error('Quote-only dispatch: '+error.message+'; quotes='+fixture.quotes().length+'; '+document.querySelector('.chat-error')?.textContent);});const quoteOnly=fixture.currentRequest(alone);
        fixture.finish(alone,'Citazione senza prompt ricevuta.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
        const beforeDelete=await window.YAAMRenderingFixture.loadChat(id);
        const deletion=await window.YAAMChat.deleteMessage(document.querySelector('.chat-msg--assistant'));
        const unavailable=[...document.querySelectorAll('.chat-message-quote-text')].map(node=>node.textContent);
        const next=fixture.data.calls.length;fixture.enter('Continua dopo la cancellazione.');await fixture.until(()=>fixture.data.calls.length===next+1);const nextPrompt=fixture.data.calls[next].prompt;
        fixture.finish(next,'Fonte eliminata.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
        return {preview,request,prompt,sent,restored,quoteOnly,beforeDelete:beforeDelete.chat,unavailable,nextPrompt};
      } finally {window.YAAM.saveChat=originalSave;window.YAAM.loadChat=originalLoad;}
    })()`);
    assert.deepEqual(result.preview,['"'+longQuote+'"']);
    assert.equal(result.request.content,'Esamina il passaggio citato.');assert.equal(result.request.quotes.length,1);
    assert.ok(chatQuotes.isReference(result.request.quotes[0]));assert.ok(JSON.stringify(result.request.quotes).length<600);
    assert.equal(result.prompt.split(longQuote).length-1,1,'source appears once in reconstructed context');
    assert.deepEqual(result.sent,{text:'"'+longQuote+'"',italic:'italic',first:'chat-message-quote'});
    assert.deepEqual(result.restored,result.preview);assert.equal(result.quoteOnly.content,'');assert.equal(result.quoteOnly.quotes.length,1);
    assert.equal(JSON.stringify(result.beforeDelete).split(longQuote).length-1,1,'JSON retains one physical source');
    assert.ok(result.beforeDelete.messages.filter(message=>message.role==='user').every(message=>message.quotes?.every(chatQuotes.isReference)));
    assert.equal(result.unavailable.length,2);assert.ok(result.unavailable.every(text=>text==='Il messaggio citato non è più disponibile.'));
    assert.ok(!result.nextPrompt.includes(longQuote));
    const disk=JSON.parse(fs.readFileSync(chatFile(linkedChatFolder,id),'utf8'));
    assert.ok(!JSON.stringify(disk).includes(longQuote),'deleted source is physically absent from JSON');
    for(const message of disk.messages) for(const ref of message.quotes||[]) assert.equal(chatQuotes.resolve(ref,disk),null);
  });

  await test('linked quotes from another chat render their excerpt and refresh when the source is deleted', async () => {
    const result=await page(`(async()=>{
      const previous=window.YAAM.readChatQuote;
      const events=[];let reads=0;
      const removed=event=>events.push(event.detail?.chatId);
      document.addEventListener('yaam-chat-quote-source-deleted',removed);
      window.YAAM.readChatQuote=async ref=>{
        reads++;
        const text=YAAMChatQuotes.resolve(ref,fixture.data.chats[ref.chatId]);
        return text===null?{ok:false}:{ok:true,text};
      };
      try {
        await fixture.openMentionChat('quote-origin-other',{messages:[{id:'source-other',role:'assistant',content:'PRIVATE_PREFIX visible quoted excerpt PRIVATE_SUFFIX',status:'complete'}]});
        const ref=YAAMChatQuotes.create(fixture.data.chats['quote-origin-other'].messages[0],'quote-origin-other','visible quoted excerpt');
        await fixture.openMentionChat('quote-destination-other',{messages:[{role:'user',content:'Confronta questa citazione.',promptText:'Confronta questa citazione.',quotes:[ref]}]});
        await fixture.until(()=>document.querySelector('.chat-message-quote-text')?.textContent==='"visible quoted excerpt"').catch(error=>{throw Error('Cross initial: '+error.message+'; visible='+document.querySelector('.chat-message-quote-text')?.textContent+'; ref='+JSON.stringify(ref));});
        const shown=document.querySelector('.chat-message-quote-text').textContent;
        await fixture.quoteMenu('.chat-msg--user .chat-message-quote-text','quoted');fixture.clickQuote();
        await fixture.until(()=>fixture.quotes()[0]==='"quoted"');
        await window.YAAMChat.flushPendingState();
        const nested=fixture.data.chats['quote-destination-other'].composerState.draft.quotes[0];
        const nestedText=YAAMChatQuotes.resolve(nested,fixture.data.chats['quote-origin-other']);
        document.querySelector('.chat-composer-quote-remove').click();await fixture.settle();
        fixture.click('[data-chat-id="quote-origin-other"] .chat-history-open');await fixture.settle();
        await window.YAAMChat.deleteMessage(document.querySelector('.chat-msg--assistant'));
        fixture.click('[data-chat-id="quote-destination-other"] .chat-history-open');await fixture.settle();
        await fixture.until(()=>document.querySelector('.chat-message-quote-text')?.textContent==='Il messaggio citato non è più disponibile.').catch(error=>{throw Error('Cross deletion: '+error.message+'; visible='+document.querySelector('.chat-message-quote-text')?.textContent+'; sourceCount='+fixture.data.chats['quote-origin-other'].messages.length+'; events='+events+'; reads='+reads);});
        return {shown,nested,nestedText,deleted:document.querySelector('.chat-message-quote-text').textContent,stored:fixture.data.chats['quote-destination-other'].messages[0]};
      } finally {window.YAAM.readChatQuote=previous;document.removeEventListener('yaam-chat-quote-source-deleted',removed);}
    })()`);
    assert.equal(result.shown,'"visible quoted excerpt"');assert.equal(result.deleted,'Il messaggio citato non è più disponibile.');
    assert.ok(chatQuotes.isReference(result.stored.quotes[0]));assert.equal(result.stored.content,'Confronta questa citazione.');
    assert.ok(chatQuotes.isReference(result.nested));assert.equal(result.nested.messageId,'source-other');assert.equal(result.nested.chatId,'quote-origin-other');assert.equal(result.nestedText,'quoted');
    assert.ok(!JSON.stringify(result.stored).includes('PRIVATE_PREFIX'));
  });

  await test('duplicate filenames use full-path tags that retain their attachment snapshots through queue editing and persistence', async () => {
    const result = await page(`(async () => {
      await fixture.openMentionChat('chat-mention-queue');
      window.YAAM.chooseChatFiles = async () => [
        {name:'delfino.png',path:'/offline/north/delfino.png'},
        {name:'delfino.png',path:'/offline/south/delfino.png'},
      ];
      fixture.click('#chat-attach'); await fixture.settle();
      fixture.input('Esamina @delf');
      const options = [...document.querySelectorAll('#chat-mention-list [role=option]')];
      const paths = options.map(node => node.title); options[1].click();
      const firstText = document.getElementById('chat-input').value.trim();
      const index = fixture.data.calls.length; fixture.click('#chat-send');
      await fixture.until(() => fixture.data.calls.length === index+1);
      fixture.enter('Confronta @/offline/north/delfino.png con @/offline/south/delfino.png insieme.');
      await fixture.settle();
      const queued = fixture.queued()[0];
      const queueMarks = [...document.querySelectorAll('.chat-queue-text .chat-mention')].map(node => node.title);
      fixture.queueAction(queued,'edit'); await fixture.settle();
      const restored = {text:document.getElementById('chat-input').value,marks:fixture.mentionMarks(),files:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent)};
      fixture.input(queued+' Descrivi le differenze.'); await fixture.settle(); fixture.click('#chat-enqueue');
      await fixture.settle(); const edited = fixture.queued()[0];
      fixture.finish(index,'Due immagini ricevute.'); await fixture.until(() => fixture.data.calls.length === index+2);
      const request = fixture.currentRequest(index+1);
      fixture.finish(index+1,'Confronto completato.'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const saved = fixture.data.chats['chat-mention-queue'];
      const savedUser = saved.messages.filter(item=>item.role==='user').at(-1);
      await fixture.openMentionChat('chat-mention-reopened',{messages:JSON.parse(JSON.stringify(saved.messages))});
      const bubble = document.querySelector('.chat-msg--user:last-of-type .chat-bubble-text') || [...document.querySelectorAll('.chat-bubble-user .chat-bubble-text')].at(-1);
      return {paths,firstText,queueMarks,restored,edited,request,savedUser,bubbleText:bubble.textContent,bubbleMarks:[...bubble.querySelectorAll('.chat-mention')].map(node=>node.title),firstRequest:fixture.currentRequest(index)};
    })()`);
    assert.deepEqual(result.paths,['/offline/north/delfino.png','/offline/south/delfino.png']);
    assert.equal(result.firstText,'Esamina @/offline/south/delfino.png');
    assert.deepEqual(result.queueMarks,result.paths); assert.deepEqual(result.restored.files,['delfino.png','delfino.png']);
    assert.deepEqual(result.restored.marks,result.paths.map(value=>'@'+value));
    assert.equal(result.edited,result.restored.text+' Descrivi le differenze.');
    const asPaths=text=>text.replace(/@(\/offline\/\w+\/delfino\.png)/g,'`$1`');
    assert.equal(result.request.content,asPaths(result.edited)); assert.deepEqual(result.request.attachments.map(item=>item.path),result.paths);
    assert.equal(result.firstRequest.content,asPaths(result.firstText)); assert.equal(result.savedUser.content,result.edited);
    assert.deepEqual(result.savedUser.attachments.map(item=>item.path),result.paths);
    assert.equal(result.bubbleText,result.edited); assert.deepEqual(result.bubbleMarks,result.paths);
  });

  await test('new attachments in queued messages can be tagged again and survive deletion of their original queue item', async () => {
    const result = await page(`(async () => {
      await fixture.openMentionChat('chat-mention-pending-files');
      const index = fixture.data.calls.length;
      fixture.enter('Una richiesta iniziale senza allegati.'); await fixture.until(() => fixture.data.calls.length===index+1);
      const attachment = {name:'Rotta del delfino.csv',path:'/offline/Rotta del delfino.csv'};
      window.YAAM.chooseChatFiles = async () => [attachment]; fixture.click('#chat-attach'); await fixture.settle();
      fixture.input('Prima analisi di @Rotta del delfino.csv.'); await fixture.settle(); fixture.click('#chat-enqueue'); await fixture.settle();
      const firstQueued = fixture.queued()[0];
      const clearedFiles = document.querySelectorAll('#chat-attachments .chat-chip').length===0;
      fixture.input('Seconda analisi di @Rotta');
      const suggested = [...document.querySelectorAll('#chat-mention-list [role=option]')].map(node=>node.title);
      fixture.mentionKey('Tab');
      const nextText = document.getElementById('chat-input').value.trim();
      await fixture.settle(); fixture.click('#chat-enqueue'); await fixture.settle();
      fixture.queueAction(firstQueued,'delete'); await fixture.settle();
      const remaining = fixture.queued();
      const marks = [...document.querySelectorAll('.chat-queue-text .chat-mention')].map(node=>node.title);
      fixture.finish(index,'Prima richiesta conclusa.'); await fixture.until(() => fixture.data.calls.length===index+2);
      const request = fixture.currentRequest(index+1);
      fixture.finish(index+1,'Rotta analizzata.'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      return {clearedFiles,suggested,nextText,remaining,marks,request};
    })()`);
    assert.equal(result.clearedFiles,true); assert.deepEqual(result.suggested,['/offline/Rotta del delfino.csv']);
    assert.equal(result.nextText,'Seconda analisi di @Rotta del delfino.csv');
    assert.deepEqual(result.remaining,[result.nextText]); assert.deepEqual(result.marks,result.suggested);
    // The model receives the tagged attachment as its full path.
    assert.deepEqual(result.request,{role:'user',content:result.nextText.replace('@Rotta del delfino.csv','`/offline/Rotta del delfino.csv`'),attachments:[{name:'Rotta del delfino.csv',path:'/offline/Rotta del delfino.csv'}]});
  });

  await test('mentions find historical attachments after compaction and remain isolated to their own chat', async () => {
    const result = await page(`(async () => {
      const attachment = {name:'Note del delfino.txt',path:'/offline/Note del delfino.txt'};
      await fixture.openMentionChat('chat-mention-compacted',{
        messages:[{role:'user',content:'Originale escluso dal nuovo prompt.',attachments:[attachment]},{role:'assistant',content:'Ho letto le note.',status:'complete'}],
        compaction:{summary:'Abbiamo discusso del delfino.',through:2,sourcePath:'chats/chat-mention-compacted.json'},
      });
      const noCurrentFiles = document.querySelectorAll('#chat-attachments .chat-chip').length===0;
      fixture.input('Riprendi @Note'); fixture.mentionKey('Tab'); await fixture.settle();
      const selected = document.getElementById('chat-input').value.trim();
      const index = fixture.data.calls.length; fixture.click('#chat-send');
      await fixture.until(() => fixture.data.calls.length===index+1);
      const prompt = fixture.data.calls[index].prompt, request = fixture.currentRequest(index);
      fixture.finish(index,'Le note sono ancora disponibili.'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      await fixture.openMentionChat('chat-mention-isolated');
      fixture.input('@Note del delfino.txt'); await fixture.settle();
      const isolated = {marks:fixture.mentionMarks(),options:document.querySelectorAll('#chat-mention-list [role=option]').length};
      fixture.click('[data-chat-id="chat-mention-compacted"] .chat-history-open'); await fixture.settle();
      fixture.input('@Note del delfino.txt'); await fixture.settle();
      return {noCurrentFiles,selected,prompt,request,isolated,restored:fixture.mentionMarks()};
    })()`);
    assert.equal(result.noCurrentFiles,true); assert.equal(result.selected,'Riprendi @Note del delfino.txt');
    assert.deepEqual(result.request,{role:'user',content:result.selected.replace('@Note del delfino.txt','`/offline/Note del delfino.txt`'),attachments:[{name:'Note del delfino.txt',path:'/offline/Note del delfino.txt'}]});
    assert.match(result.prompt,/Abbiamo discusso del delfino/); assert.doesNotMatch(result.prompt,/Originale escluso dal nuovo prompt/);
    assert.deepEqual(result.isolated,{marks:[],options:0}); assert.deepEqual(result.restored,['@Note del delfino.txt']);
  });

  await test('mention highlights track multiline scrolling and the suggestion menu stays inside a narrow viewport', async () => {
    const previous = await page('YAAMChat.active()?.chat?.id');
    win.setContentSize(1000,600);
    const result = await page(`(async () => {
      document.documentElement.style.setProperty('--project-sidebar-width','1000px');
      document.documentElement.style.setProperty('--chat-history-width','1000px');
      await fixture.openMentionChat('chat-mention-layout');
      window.YAAM.chooseChatFiles = async () => [{name:'Rapporto delfini settembre.pdf',path:'/offline/Rapporto delfini settembre.pdf'}];
      fixture.click('#chat-attach'); await fixture.settle();
      const input = document.getElementById('chat-input'), mirror = document.querySelector('.chat-input-mirror');
      fixture.input(Array.from({length:16},(_,i) => 'Riga '+i+' @Rapporto delfini settembre.pdf da leggere.').join('\\n')+'\\n@Rapp');
      await fixture.settle();
      input.scrollTop = input.scrollHeight; input.dispatchEvent(new Event('scroll'));
      await fixture.settle();
      const popup = document.getElementById('chat-mention-menu'), rect=popup.getBoundingClientRect(), box=input.getBoundingClientRect();
      const inputStyle = getComputedStyle(input), mirrorStyle = getComputedStyle(mirror);
      const typography = ['fontFamily','fontSize','fontWeight','lineHeight','paddingTop','paddingRight','paddingBottom','paddingLeft','whiteSpace','overflowWrap'].map(key => [key,inputStyle[key],mirrorStyle[key]]);
      const transform = new DOMMatrix(mirrorStyle.transform);
      return {marks:fixture.mentionMarks().length,scroll:input.scrollTop,transformY:transform.f,width:mirror.getBoundingClientRect().width,inputWidth:input.clientWidth,typography,
        popup:{left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom},inputTop:box.top,viewportWidth:innerWidth,viewportHeight:innerHeight,
        visible:!popup.classList.contains('hidden'),overflow:document.getElementById('chat-view').scrollWidth>document.getElementById('chat-view').clientWidth+1};
    })()`);
    assert.equal(result.marks,16); assert.ok(result.scroll>0); assert.equal(result.transformY,-result.scroll);
    assert.ok(Math.abs(result.width-result.inputWidth)<1); for (const [key,input,mirror] of result.typography) assert.equal(mirror,input,key);
    assert.equal(result.visible,true); assert.equal(result.overflow,false);
    assert.ok(result.popup.left>=0 && result.popup.right<=result.viewportWidth);
    assert.ok(result.popup.top>=0 && result.popup.bottom<=result.inputTop && result.popup.bottom<=result.viewportHeight);
    win.webContents.sendInputEvent({type:'mouseMove',x:10,y:10});
    await page('new Promise(resolve => setTimeout(resolve,220))');
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-mentions-ui.png'),(await win.webContents.capturePage()).toPNG());
    process.stdout.write('SCREENSHOT /private/tmp/YAAM-mentions-ui.png\n');
    win.setContentSize(1100,720);
    await page(`(async () => {
      document.documentElement.style.setProperty('--project-sidebar-width','240px');
      document.documentElement.style.setProperty('--chat-history-width','256px');
      const previous = ${JSON.stringify(previous || '')};
      if (previous) fixture.click('[data-chat-id="' + previous + '"] .chat-history-open'); await fixture.settle();
    })()`);
  });

  await test('provider logos keep saved and in-flight response attribution when the composer provider changes', async () => {
    const result = await page(`(async () => {
      await fixture.openMentionChat('chat-provider-icons', {messages:[
        {role:'assistant',content:'Risposta OpenAI.',status:'complete',provider:'openai',context:{provider:'claude'}},
        {role:'assistant',content:'Risposta Claude.',status:'complete',context:{provider:'claude'}},
        {role:'assistant',content:'Risposta Grok.',status:'complete',provider:'grok'},
        {role:'assistant',content:'Risposta precedente senza provider registrato.',status:'complete'},
      ]});
      const filename = image => image ? image.getAttribute('src').split('/').at(-1) : null;
      const attribution = () => [...document.querySelectorAll('.chat-msg--assistant')].map(node => ({
        label:node.querySelector('.chat-message-label').textContent,
        icon:filename(node.querySelector('.chat-avatar img')),
      }));
      const original = attribution();
      fixture.selectProvider('grok'); await fixture.settle();
      const afterSwitch = attribution();
      const index = fixture.data.calls.length;
      fixture.enter('Rispondi usando il provider scelto.');
      await fixture.until(() => fixture.data.calls.length === index+1);
      fixture.selectProvider('claude'); await fixture.settle();
      fixture.emit(index,'Questa risposta viene da Grok.'); await fixture.settle();
      const during = {attribution:attribution(),selected:filename(document.querySelector('#chat-provider-button img'))};
      fixture.finish(index,'Questa risposta viene da Grok.');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const persisted = fixture.data.chats['chat-provider-icons'].messages.at(-1);
      fixture.click('#chat-new'); await fixture.settle();
      fixture.click('[data-chat-id="chat-provider-icons"] .chat-history-open'); await fixture.settle();
      const reopened = attribution();
      fixture.selectProvider('grok'); await fixture.settle();
      if(document.getElementById('chat-provider-button').getAttribute('aria-expanded')!=='true')fixture.click('#chat-provider-button');
      const menuImages = [...document.querySelectorAll('#chat-provider-list img')];
      await Promise.all(menuImages.map(image => image.decode()));
      const images = menuImages.map(image => ({file:filename(image),decoded:image.complete && image.naturalWidth>0}));
      const themeFilters = {};
      for (const theme of ['light','dark']) {
        document.documentElement.setAttribute('data-theme',theme);
        await fixture.settle();
        themeFilters[theme] = [...document.querySelectorAll('#chat-view .provider-icon-mono')].map(image => getComputedStyle(image).filter);
      }
      document.getElementById('chat-thread').scrollTop = 0;
      return {original,afterSwitch,during,reopened,persistedProvider:persisted.provider,requestProvider:fixture.data.calls[index].provider,images,themeFilters};
    })()`);
    const original = [
      {label:'OpenAI',icon:'openai.png'}, {label:'Claude',icon:'claude-ai.png'},
      {label:'Grok',icon:'grok.png'}, {label:'YAAM',icon:null},
    ];
    assert.deepEqual(result.original,original); assert.deepEqual(result.afterSwitch,original);
    const completed = [...original,{label:'Grok',icon:'grok.png'}];
    assert.deepEqual(result.during,{attribution:completed,selected:'grok.png'});
    assert.deepEqual(result.reopened,completed);
    assert.equal(result.persistedProvider,'grok'); assert.equal(result.requestProvider,'grok');
    assert.deepEqual(result.images,[{file:'openai.png',decoded:true},{file:'claude-ai.png',decoded:true},{file:'grok.png',decoded:true}]);
    assert.ok(result.themeFilters.light.length>=3);
    assert.ok(result.themeFilters.light.every(filter => filter==='none'));
    assert.ok(result.themeFilters.dark.every(filter => filter==='invert(1)'));
    win.webContents.sendInputEvent({type:'mouseMove',x:10,y:10});
    await page('new Promise(resolve => setTimeout(resolve,220))');
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-provider-icons.png'),(await win.webContents.capturePage()).toPNG());
    process.stdout.write('SCREENSHOT /private/tmp/YAAM-provider-icons.png\n');
    await page(`(() => { document.documentElement.setAttribute('data-theme','light'); if(document.getElementById('chat-provider-button').getAttribute('aria-expanded')==='true')fixture.click('#chat-provider-button'); })()`);
  });

  await page(`(() => {
    fixture.previewImage = (width,height) => {
      const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
      const ctx=canvas.getContext('2d');ctx.fillStyle='#367992';ctx.fillRect(0,0,width,height);
      return canvas.toDataURL('image/png');
    };
    fixture.previewSources={thumb:fixture.previewImage(96,48),full:fixture.previewImage(480,240)};
    const inline=YAAM.loadOutputPreview, viewer=YAAM.loadDocumentPreview;
    const isImage=source=>/\\.(png|jpg)$/i.test(source);
    fixture.imageMarkup=()=>({ok:true,kind:'markup',html:'<img class="markdown-image" src="'+fixture.previewSources.thumb+'">',d3:''});
    fixture.installImagePreviewMock=()=>{
      YAAM.loadOutputPreview=(source,options)=>isImage(source)?Promise.resolve(fixture.imageMarkup()):inline(source,options);
      YAAM.loadDocumentPreview=(source,options)=>isImage(source)
        ?Promise.resolve({ok:true,kind:'image',src:fixture.previewSources.full,name:source.split('/').at(-1)}):viewer(source,options);
    };
    fixture.attachmentChip=name=>[...document.querySelectorAll('#chat-attachments .chat-chip')].find(node=>node.querySelector('.chat-chip-name')?.textContent===name);
    fixture.imageAttachments=[
      {name:'Delfino al tramonto.png',path:'/offline/Delfino al tramonto.png'},
      {name:'Seconda foto.JPG',path:'/offline/Seconda foto.JPG'},
      {name:'Note del delfino.pdf',path:'/offline/Note del delfino.pdf'},
    ];
  })()`);

  await test('image attachments keep separate preview and mention controls', async () => {
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-image-attachments');fixture.installImagePreviewMock();
      YAAM.chooseChatFiles=async()=>fixture.imageAttachments;
      fixture.click('#chat-attach');
      await fixture.until(()=>fixture.attachmentChip('Delfino al tramonto.png')?.querySelector('img')?.naturalWidth>0);
      const chip=fixture.attachmentChip('Delfino al tramonto.png'),input=document.getElementById('chat-input');
      const button=chip.querySelector('.chat-file-preview-open');
      fixture.input('Guarda ');chip.querySelector('.chat-chip-mention').click();await fixture.settle();
      const mention={text:input.value,marks:fixture.mentionMarks(),open:!!document.querySelector('#document-preview[open]')};
      button.focus();button.click();
      await fixture.until(()=>document.querySelector('#document-preview[open] .document-preview-stage img')?.naturalWidth===480);
      const dialog=document.getElementById('document-preview'),image=dialog.querySelector('.document-preview-stage img');
      const rect=image.getBoundingClientRect();
      const viewer={title:document.getElementById('document-preview-title').textContent,alt:image.alt,modal:dialog.matches(':modal'),
        bounded:rect.left>=0&&rect.top>=0&&rect.right<=innerWidth&&rect.bottom<=innerHeight};
      dialog.querySelector('[data-document-preview-action="close"]').click();await fixture.settle();
      return {mention,viewer,focus:document.activeElement===button,open:dialog.open,ariaLabel:button.getAttribute('aria-label')};
    })()`);
    assert.match(result.ariaLabel,/Delfino al tramonto\.png/);
    assert.deepEqual(result.mention,{text:'Guarda @Delfino al tramonto.png ',marks:['@Delfino al tramonto.png'],open:false});
    assert.deepEqual(result.viewer,{title:'Delfino al tramonto.png',alt:'Delfino al tramonto.png',modal:true,bounded:true});
    assert.equal(result.focus,true);assert.equal(result.open,false);
  });

  await test('attachment previews stay transient when submitting and persisting the message', async () => {
    const result = await page(`(async () => {
      const index=fixture.data.calls.length;fixture.input('Descrivi @Delfino al tramonto.png.');await fixture.settle();fixture.click('#chat-send');
      await fixture.until(()=>fixture.data.calls.length===index+1);
      const request=fixture.currentRequest(index),prompt=fixture.data.calls[index].prompt;
      fixture.finish(index,'Un delfino davanti allo sfondo blu.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      const saved=fixture.data.chats['chat-image-attachments'];
      return {request,prompt,savedUser:saved.messages.find(item=>item.role==='user'),savedJson:JSON.stringify(saved),remaining:document.querySelectorAll('#chat-attachments .chat-chip').length,previewOpen:document.getElementById('chat-image-preview').open};
    })()`);
    assert.equal(result.request.content,'Descrivi `/offline/Delfino al tramonto.png`.');
    const attachments=[{name:'Delfino al tramonto.png',path:'/offline/Delfino al tramonto.png'},{name:'Seconda foto.JPG',path:'/offline/Seconda foto.JPG'},{name:'Note del delfino.pdf',path:'/offline/Note del delfino.pdf'}];
    assert.deepEqual(result.request.attachments,attachments);assert.deepEqual(result.savedUser.attachments,attachments);
    assert.doesNotMatch(result.prompt,/data:image|previewSources|thumbnail/);assert.doesNotMatch(result.savedJson,/data:image|previewSources|thumbnail/);
    assert.equal(result.remaining,0);assert.equal(result.previewOpen,false);
  });

  await test('the shared PDF viewer paints the first page in the draft and sent message', async () => {
    const pdfBase64=makePdf().toString('base64');
    const result=await page(`(async()=>{
      const original=YAAM.loadDocumentPreview;
      const bytes=Uint8Array.from(atob(${JSON.stringify(pdfBase64)}),c=>c.charCodeAt(0));
      const source='/offline/Note del delfino.pdf',calls=[];
      YAAM.loadDocumentPreview=async(path,options)=>{calls.push(options);return {ok:true,kind:'pdf',name:'Note del delfino.pdf',bytes:bytes.slice()}};
      try {
        await fixture.openMentionChat('chat-pdf-preview');
        YAAM.chooseChatFiles=async()=>[{name:'Note del delfino.pdf',path:source}];
        fixture.click('#chat-attach');
        const inspect=async selector=>{
          await fixture.until(()=>!!document.querySelector(selector+' .chat-file-preview-open'));
          document.querySelector(selector+' .chat-file-preview-open').click();
          await fixture.until(()=>document.querySelector('#document-preview[open] .document-preview-canvas')?.width>0
            && document.getElementById('document-preview-status')?.hidden);
          const canvas=document.querySelector('.document-preview-canvas');
          const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
          const painted=data.some((value,index)=>index%4!==3&&value<220);
          YAAMDocumentPreview.close();
          return painted;
        };
        const draft=await inspect('#chat-attachments');
        const index=fixture.data.calls.length;
        fixture.enter('Leggi il PDF');await fixture.until(()=>fixture.data.calls.length===index+1);
        const sent=await inspect('.chat-msg--user');
        fixture.finish(index,'Ho letto il PDF.');
        await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
        return {draft,sent,calls,saved:JSON.stringify(fixture.data.chats['chat-pdf-preview'])};
      } finally { YAAM.loadDocumentPreview=original;YAAMDocumentPreview.close(); }
    })()`);
    assert.equal(result.draft,true);assert.equal(result.sent,true);
    assert.deepEqual(result.calls,[{conversationId:'chat-pdf-preview',attachment:true},{conversationId:'chat-pdf-preview'}]);
    assert.doesNotMatch(result.saved,/data:image|%PDF-/);
  });

  await test('a restored attachment keeps its conversation through inline pagination and re-opening', async () => {
    const result=await page(`(async()=>{
      const original=YAAM.loadOutputPreview;
      const id='chat-restored-attachment-scope',source='/offline/restored.txt',calls=[];
      YAAM.loadOutputPreview=async(path,options)=>{
        if(path!==source)return original(path,options);
        calls.push(options);
        if(options?.conversationId!==id)return {ok:false};
        const offset=options.offset||0;
        return {ok:true,kind:'text-page',html:'',d3:'',textPage:{text:'Page '+offset,offset,
          nextOffset:offset+100,totalBytes:200,version:'v1',hasMore:offset===0}};
      };
      try {
        await fixture.openMentionChat(id,{messages:[{role:'user',content:'Allegato inviato',attachments:[{name:'restored.txt',path:source}]}]});
        const selector='#chat-thread .markdown-paged-text';
        await fixture.until(()=>!!document.querySelector(selector));
        document.querySelector(selector).lastElementChild.click();
        await fixture.until(()=>document.querySelector(selector)?.textContent.includes('Page 100'));
        fixture.click('#chat-new');await fixture.settle();
        await YAAMChat.openChat(id);
        await fixture.until(()=>YAAMChat.active()?.chat?.id===id&&!!document.querySelector(selector));
        return {calls,saved:JSON.stringify(YAAMChat.active().chat)};
      } finally { YAAM.loadOutputPreview=original; }
    })()`);
    assert.ok(result.calls.some(call=>call.offset===100));
    assert.ok(result.calls.every(call=>call.conversationId==='chat-restored-attachment-scope'));
    assert.doesNotMatch(result.saved,/Page 100/);
  });

  await test('attachment requests sharing a path stay isolated by conversation and retry after parking', async () => {
    const result = await page(`(async () => {
      const originalImage = YAAM.previewChatImage, originalDocument = YAAM.previewChatDocument;
      const calls = [], resolvers = [], root = document.createElement('div');
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 16;
      const src = canvas.toDataURL('image/png');
      document.getElementById('chat-thread').append(root);
      const make = (name, id) => {
        const button = document.createElement('button');
        YAAMChatAttachmentPreview.mount(button, {name, path:'/offline/'+name}, {conversationId:id});
        root.append(button); return button;
      };
      try {
        YAAM.previewChatImage = (path, options) => new Promise(resolve => {
          calls.push({path, options}); resolvers.push(() => resolve(options.conversationId==='chat-allowed' ? {ok:true, src} : {ok:false}));
        });
        YAAM.previewChatDocument = (path, options) => new Promise(resolve => {
          calls.push({path, options}); resolvers.push(() => resolve(options.conversationId==='chat-allowed' ? {ok:true, kind:'text', text:'Allowed only'} : {ok:false}));
        });
        const allowedImage = make('same.png', 'chat-allowed'), deniedImage = make('same.png', 'chat-denied');
        const allowedText = make('same.txt', 'chat-allowed'), deniedText = make('same.txt', 'chat-denied');
        await fixture.until(() => calls.length >= 2); await fixture.settle();
        const distinct = calls.map(call => call.path+':'+call.options?.conversationId).sort();
        resolvers.splice(0).forEach(resolve => resolve());
        await YAAMChatAttachmentPreview.refresh(root);
        const visibility = [allowedImage, deniedImage, allowedText, deniedText].map(button => !button.classList.contains('hidden'));
        const pendingImage = make('parked.png', 'chat-allowed');
        await fixture.until(() => calls.some(call => call.path.endsWith('/parked.png')));
        root.remove(); resolvers.splice(0).forEach(resolve => resolve()); await fixture.settle();
        const parked = pendingImage.classList.contains('hidden');
        document.getElementById('chat-thread').append(root);
        YAAM.previewChatImage = async (path, options) => { calls.push({path, options}); return options.conversationId==='chat-allowed' ? {ok:true, src} : {ok:false}; };
        YAAM.previewChatDocument = async (path, options) => options.conversationId==='chat-allowed' ? {ok:true, kind:'text', text:'Allowed only'} : {ok:false};
        await YAAMChatAttachmentPreview.refresh(root);
        return {distinct, visibility, parked, restored:!pendingImage.classList.contains('hidden'), parkedCalls:calls.filter(call => call.path.endsWith('/parked.png')).length};
      } finally { root.remove(); resolvers.splice(0).forEach(resolve => resolve()); YAAM.previewChatImage=originalImage; YAAM.previewChatDocument=originalDocument; }
    })()`);
    assert.deepEqual(result.distinct, ['/offline/same.png:chat-allowed','/offline/same.png:chat-denied','/offline/same.txt:chat-allowed','/offline/same.txt:chat-denied']);
    assert.deepEqual(result.visibility, [true,false,true,false]);
    assert.equal(result.parked, true);
    assert.equal(result.restored, true);
    assert.equal(result.parkedCalls, 2);
  });

  await test('generated markdown images preserve their existing native preview route', async () => {
    const result = await page(`(async () => {
      const original = YAAM.previewChatImage, calls = [], root = document.createElement('div');
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 16;
      const src = canvas.toDataURL('image/png');
      const img = document.createElement('img'); img.className = 'markdown-image markdown-image-pending';
      img.setAttribute('data-YAAM-file', '/offline/generated.png'); root.append(img);
      document.getElementById('chat-thread').append(root);
      try {
        YAAM.previewChatImage = async (path, options) => {
          calls.push({path, options});
          return options?.conversationId ? {ok:false} : {ok:true, src};
        };
        YAAMChatAttachmentPreview.prepare(root);
        await fixture.until(() => img.getAttribute('src') === src);
        img.click();
        await fixture.until(() => !document.getElementById('chat-image-preview-image').hidden);
        return {calls, visible:document.getElementById('chat-image-preview').open};
      } finally { YAAMChatAttachmentPreview.close(); root.remove(); YAAM.previewChatImage = original; }
    })()`);
    assert.equal(result.visible, true);
    assert.equal(result.calls.length, 2);
    assert.ok(result.calls.every(call => !call.options.conversationId && call.options.thumbnail === false));
  });

  await test('failed attachments stay removable and closing their chat cancels a pending viewer', async () => {
    const result=await page(`(async()=>{
      const inline=YAAM.loadOutputPreview, viewer=YAAM.loadDocumentPreview;
      const files=[{name:'Unavailable.png',path:'/offline/Unavailable.png'}];
      const errorKey='Could not load the preview.';
      try {
        await fixture.openMentionChat('chat-image-errors');
        YAAM.chooseChatFiles=async()=>files;
        YAAM.loadOutputPreview=async()=>({ok:false,errorKey});
        fixture.click('#chat-attach');
        await fixture.until(()=>!!document.querySelector('#chat-attachments .markdown-preview-status.is-error'));
        const card=fixture.attachmentChip(files[0].name);
        const error=card.querySelector('.markdown-preview-status.is-error').textContent;
        card.querySelector('.chat-attachment-remove').click();
        const removed=!fixture.attachmentChip(files[0].name);
        YAAM.loadOutputPreview=async()=>fixture.imageMarkup();
        let resolveViewer;
        YAAM.loadDocumentPreview=()=>new Promise(resolve=>{resolveViewer=resolve});
        fixture.click('#chat-attach');
        await fixture.until(()=>!!document.querySelector('#chat-attachments .chat-file-preview-open'));
        fixture.click('#chat-attachments .chat-file-preview-open');
        await fixture.until(()=>!!resolveViewer);
        await fixture.openMentionChat('chat-image-after-modal');
        resolveViewer({ok:true,kind:'image',src:fixture.previewSources.full});await fixture.settle();
        return {error,expected:t(errorKey),removed,open:!!document.querySelector('#document-preview[open]'),
          remaining:document.querySelectorAll('#chat-attachments .chat-chip').length};
      } finally { YAAM.loadOutputPreview=inline;YAAM.loadDocumentPreview=viewer; }
    })()`);
    assert.equal(result.error,result.expected);
    assert.deepEqual({removed:result.removed,open:result.open,remaining:result.remaining},{removed:true,open:false,remaining:0});
  });

  await test('many attachments and their shared viewer stay bounded at the minimum window size', async () => {
    win.setContentSize(1000,600);
    const result=await page(`(async()=>{
      document.documentElement.style.setProperty('--project-sidebar-width','1000px');document.documentElement.style.setProperty('--chat-history-width','1000px');
      await fixture.openMentionChat('chat-image-narrow');fixture.installImagePreviewMock();
      YAAM.chooseChatFiles=async()=>Array.from({length:8},(_,index)=>({name:'Delfino con un nome molto lungo – immagine '+index+'.png',path:'/offline/delfino-'+index+'.png'}));
      fixture.click('#chat-attach');
      const attachments=document.getElementById('chat-attachments'),view=document.getElementById('chat-view'),input=document.getElementById('chat-input');
      await fixture.until(()=>attachments.querySelectorAll('.chat-file-preview-open').length===8&&attachments.querySelector('img')?.naturalWidth>0);
      const before={viewOverflow:view.scrollWidth>view.clientWidth+1,attachmentOverflow:attachments.scrollWidth>attachments.clientWidth+1,
        above:attachments.getBoundingClientRect().bottom<=input.getBoundingClientRect().top,inputVisible:input.getBoundingClientRect().bottom<=innerHeight};
      fixture.click('#chat-attachments .chat-file-preview-open');
      await fixture.until(()=>document.querySelector('#document-preview[open] .document-preview-stage img')?.naturalWidth===480);
      const box=document.getElementById('document-preview').getBoundingClientRect(),img=document.querySelector('.document-preview-stage img').getBoundingClientRect();
      YAAMDocumentPreview.close();
      document.documentElement.style.setProperty('--project-sidebar-width','240px');document.documentElement.style.setProperty('--chat-history-width','256px');
      return {before,boxBounded:box.left>=0&&box.top>=0&&box.right<=innerWidth&&box.bottom<=innerHeight,imageBounded:img.left>=box.left&&img.top>=box.top&&img.right<=box.right&&img.bottom<=box.bottom};
    })()`);
    assert.deepEqual(result.before,{viewOverflow:false,attachmentOverflow:false,above:true,inputVisible:true});
    assert.equal(result.boxBounded,true);assert.equal(result.imageBounded,true);
    win.setContentSize(1100,720);
  });

  const previewStress = !testFilter || [600, 560].some(height => testFilter.test('file previews, 16 knowledge references and 5 queued messages fit at 1000x'+height));
  if (previewStress) await page(`(async()=>{
    await fixture.openMentionChat('chat-image-layout-stress');
    fixture.installImagePreviewMock();
    YAAM.chooseChatFiles=async()=>Array.from({length:8},(_,i)=>({name:'Delfino '+i+'.png',path:'/offline/stress-'+i+'.png'}));
    fixture.data.kb=Array.from({length:16},(_,index)=>({kind:'file',name:'Knowledge reference with a long filename '+index+'.md',path:'docs/reference-'+index+'.md'}));
    fixture.click('#chat-kb-add');fixture.imageStressRequest=fixture.data.calls.length;
    fixture.enter('Analizza i riferimenti mentre preparo altre immagini.');await fixture.until(()=>fixture.data.calls.length===fixture.imageStressRequest+1);
    for(let index=1;index<=5;index++)fixture.enter('Confronta i riferimenti e il delfino, messaggio in coda '+index);
    fixture.click('#chat-attach');await fixture.until(()=>document.querySelectorAll('#chat-attachments .chat-file-preview-open').length===8);
    fixture.input('Una bozza su più righe\\ncon immagini da confrontare\\nmentre il modello risponde\\ne altre richieste sono in coda\\ncon i riferimenti della base di conoscenza.');await fixture.settle();
  })()`);
  for(const height of [600,560]) {
    await test('file previews, 16 knowledge references and 5 queued messages fit at 1000x'+height, async()=>{
      win.setContentSize(1000,height);
      const metrics=await page(`(async()=>{
        document.documentElement.style.setProperty('--project-sidebar-width','1000px');document.documentElement.style.setProperty('--chat-history-width','1000px');
        await new Promise(resolve=>setTimeout(resolve,220));
        const rect=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
        const context=document.querySelector('.chat-composer-context'),contextRect=rect('.chat-composer-context'),preview=rect('#chat-attachments .chat-file-preview-open');
        context.scrollTop=context.scrollHeight;const kbScrolled=rect('#chat-kb-list');context.scrollTop=0;
        return {view:rect('#chat-view'),composer:rect('.chat-composer'),attachments:rect('#chat-attachments'),input:rect('#chat-input'),send:rect('#chat-send'),enqueue:rect('#chat-enqueue'),provider:rect('#chat-provider-button'),permission:rect('#chat-permission-button'),kb:rect('#chat-kb-list'),queue:rect('#chat-queue'),queueHeading:rect('.chat-queue-heading'),thread:rect('#chat-thread'),scroll:document.getElementById('chat-view').scrollWidth,kbCount:document.querySelectorAll('.chat-kb-item').length,queued:fixture.queued().length,previews:document.querySelectorAll('#chat-attachments .chat-file-preview-open').length,context:contextRect,preview,kbScrolled};
      })()`);
      process.stdout.write('IMAGE_LAYOUT '+JSON.stringify(metrics)+'\n');
      assert.equal(metrics.kbCount,16);assert.equal(metrics.queued,5);assert.equal(metrics.previews,8);
      for(const name of ['composer','attachments','input','send','enqueue','provider','permission','kb','queue']) {
        const r=metrics[name];assert.ok(r.x>=metrics.view.x-1&&r.right<=metrics.view.right+1,name+' exceeds horizontal bounds');
        assert.ok(r.y>=-1&&r.bottom<=height+1,name+' exceeds vertical bounds: '+JSON.stringify(r));
      }
      assert.ok(metrics.thread.height>=80,'chat thread too short: '+metrics.thread.height);
      assert.ok(metrics.attachments.bottom<=metrics.input.y+1,'images overlap the textarea');
      assert.ok(metrics.context.bottom<=metrics.input.y+1,'scrollable attachment context overlaps the textarea');
      assert.ok(metrics.preview.height>=24&&metrics.preview.y>=metrics.context.y&&metrics.preview.bottom<=metrics.context.bottom,'first preview control is clipped');
      assert.ok(metrics.kbScrolled.y>=metrics.context.y-1&&metrics.kbScrolled.bottom<=metrics.context.bottom+1,'knowledge references cannot be reached by scrolling');
      assert.ok(metrics.input.bottom<=metrics.provider.y+1,'textarea overlaps provider');
      assert.ok(metrics.queue.height>=metrics.queueHeading.height+24,'queue actions have no visible space');
      assert.ok(metrics.scroll<=metrics.view.width+1,'main panel overflows horizontally');
    });
  }
  if (previewStress) await page(`(async()=>{
    for(const queued of fixture.queued())fixture.queueAction(queued,'delete');
    fixture.finish(fixture.imageStressRequest,'Riferimenti analizzati.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
    document.documentElement.style.setProperty('--project-sidebar-width','240px');document.documentElement.style.setProperty('--chat-history-width','256px');
  })()`);
  win.setContentSize(1100,720);

  await test('history rename edits current and inactive titles without switching chats or changing the composer',async()=>{
    const result=await page(`(async()=>{
      const messages=[{role:'user',content:'Messaggio originale della cronologia.',attachments:[]}];
      await fixture.openMentionChat('chat-rename-inactive',{identifier:{custom:'Inactive1'},title:'Titolo archiviato',messages,createdAt:'2026-09-01T09:00:00Z',customMetadata:{kept:true}});
      await fixture.openMentionChat('chat-rename-current',{identifier:{custom:'Current1'},title:'Titolo corrente',messages});
      window.YAAM.chooseChatFiles=async()=>[{name:'Bozza da conservare.txt',path:'/offline/Bozza da conservare.txt'}];fixture.click('#chat-attach');await fixture.settle();fixture.selectEffort(2);fixture.input('Bozza ancora da inviare.');
      fixture.renameRow=id=>document.querySelector('[data-chat-id="'+id+'"]');
      fixture.openRename=async id=>{const control=fixture.renameRow(id).querySelector('.chat-history-rename');control.scrollIntoView({block:'center'});await fixture.settle();control.click();await fixture.settle();};
      fixture.renameInput=value=>{const input=document.getElementById('chat-rename-input');input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));};
      fixture.submitRename=()=>document.getElementById('chat-rename-form').requestSubmit();
      fixture.renameDraft=()=>({id:document.querySelector('.chat-history-item.is-current')?.dataset.chatId,text:document.getElementById('chat-input').value,files:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent),provider:document.getElementById('chat-provider-button').textContent,model:document.getElementById('chat-model').value,effort:document.getElementById('chat-effort').getAttribute('aria-valuetext'),queue:fixture.queued(),calls:fixture.data.calls.length});
      const before=fixture.renameDraft(),original=JSON.parse(JSON.stringify(fixture.data.chats['chat-rename-inactive']));
      const action=fixture.renameRow('chat-rename-inactive').querySelector('.chat-history-rename'),label={aria:action.getAttribute('aria-label'),tooltip:action.title||action.dataset.tip};
      await fixture.openRename('chat-rename-inactive');
      const input=document.getElementById('chat-rename-input'),dialog=document.getElementById('chat-rename-dialog');
      const initial={open:dialog.open,value:input.value,maximum:input.maxLength,focused:document.activeElement===input,title:dialog.textContent.includes('Rinomina chat'),inputLabel:document.querySelector('label[for="chat-rename-input"]').textContent.trim()};
      fixture.renameInput('Archivio dei delfini');fixture.submitRename();await fixture.until(()=>!dialog.open);
      const afterInactive=fixture.renameDraft(),inactive=JSON.parse(JSON.stringify(fixture.data.chats['chat-rename-inactive']));
      await fixture.openRename('chat-rename-current');fixture.renameInput('Conversazione sui delfini');fixture.submitRename();await fixture.until(()=>!dialog.open);
      const afterCurrent=fixture.renameDraft();window.YAAMChat.show();await fixture.settle();
      const titles=['chat-rename-inactive','chat-rename-current'].map(id=>fixture.renameRow(id).querySelector('.chat-history-title').textContent);
      return {before,afterInactive,afterCurrent,original,inactive,label,initial,titles,renamed:fixture.data.renamed.slice(-2)};
    })()`);
    assert.deepEqual(result.afterInactive,result.before);assert.deepEqual(result.afterCurrent,result.before);
    assert.deepEqual(result.inactive,{...result.original,title:'Archivio dei delfini',titleEdited:true});
    assert.deepEqual(result.label,{aria:'Rinomina chat',tooltip:'Rinomina chat'});
    assert.deepEqual(result.initial,{open:true,value:'Titolo archiviato',maximum:120,focused:true,title:true,inputLabel:'Titolo della chat'});
    assert.deepEqual(result.titles,['Archivio dei delfini','Conversazione sui delfini']);
    assert.deepEqual(result.renamed,[{id:'chat-rename-inactive',title:'Archivio dei delfini'},{id:'chat-rename-current',title:'Conversazione sui delfini'}]);
  });

  await test('history rename cancels without an API call and reports empty or failed titles inline before retry',async()=>{
    const result=await page(`(async()=>{
      const before=fixture.data.renamed.length;await fixture.openRename('chat-rename-current');fixture.renameInput('Titolo da annullare');fixture.click('#chat-rename-cancel');await fixture.settle();
      const canceled={closed:!document.getElementById('chat-rename-dialog').open,calls:fixture.data.renamed.length-before,title:fixture.data.chats['chat-rename-current'].title};
      await fixture.openRename('chat-rename-current');fixture.renameInput('   ');fixture.submitRename();await fixture.settle();
      const input=document.getElementById('chat-rename-input'),error=document.getElementById('chat-rename-error'),dialog=document.getElementById('chat-rename-dialog');
      const empty={open:dialog.open,calls:fixture.data.renamed.length-before,visible:!error.hidden,text:error.textContent,invalid:input.getAttribute('aria-invalid')};
      fixture.data.renameResult={ok:false,errorKey:'Could not rename the chat.'};fixture.renameInput('Titolo dopo errore');fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-confirm').disabled&&!error.hidden&&error.textContent.includes('rinominare'));
      const context=document.createElement('canvas').getContext('2d');context.fillStyle=getComputedStyle(error).color;context.fillRect(0,0,1,1);
      const failure={open:dialog.open,text:error.textContent,role:error.getAttribute('role'),color:[...context.getImageData(0,0,1,1).data],title:fixture.data.chats['chat-rename-current'].title};
      delete fixture.data.renameResult;fixture.submitRename();await fixture.until(()=>!dialog.open);
      return {canceled,empty,failure,retried:fixture.data.chats['chat-rename-current'].title,calls:fixture.data.renamed.length-before};
    })()`);
    assert.deepEqual(result.canceled,{closed:true,calls:0,title:'Conversazione sui delfini'});
    assert.deepEqual(result.empty,{open:true,calls:0,visible:true,text:'Inserisci un titolo per la chat.',invalid:'true'});
    assert.equal(result.failure.open,true);assert.equal(result.failure.text,'Impossibile rinominare la chat.');assert.equal(result.failure.role,'alert');assert.equal(result.failure.title,'Conversazione sui delfini');
    assert.ok(result.failure.color[0]>result.failure.color[1]&&result.failure.color[0]>result.failure.color[2]);
    assert.equal(result.retried,'Titolo dopo errore');assert.equal(result.calls,2);
  });

  await test('renaming an active response preserves its run and queue and persists the custom title after both replies',async()=>{
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-rename-running',{identifier:{custom:'Running1'},title:'Titolo iniziale'});
      const index=fixture.data.calls.length;fixture.enter('Prima richiesta della conversazione.');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.enter('Seconda richiesta in coda.');fixture.input('Bozza durante la risposta.');const before=fixture.renameDraft();
      await fixture.openRename('chat-rename-running');fixture.renameInput('Titolo scelto durante la risposta');fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-dialog').open);
      const after=fixture.renameDraft(),running=document.getElementById('chat-send').classList.contains('is-stop');
      fixture.finish(index,'Prima risposta completata.');await fixture.until(()=>fixture.data.calls.length===index+2);
      fixture.finish(index+1,'Seconda risposta completata.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      window.YAAMChat.show();await fixture.settle();
      const saved=JSON.parse(JSON.stringify(fixture.data.chats['chat-rename-running'])),lastInput=[...fixture.data.saveInputs].reverse().find(chat=>chat.id==='chat-rename-running');
      return {before,after,running,saved,lastTitle:lastInput.title,lastEdited:lastInput.titleEdited,visibleTitle:fixture.renameRow('chat-rename-running').querySelector('.chat-history-title').textContent,draft:document.getElementById('chat-input').value,calls:fixture.data.calls.length-index,queue:fixture.queued()};
    })()`);
    assert.deepEqual(result.after,result.before);assert.equal(result.running,true);assert.equal(result.calls,2);assert.deepEqual(result.queue,[]);
    assert.equal(result.saved.title,'Titolo scelto durante la risposta');assert.equal(result.saved.titleEdited,true);assert.equal(result.lastTitle,result.saved.title);assert.equal(result.lastEdited,true);assert.equal(result.visibleTitle,result.saved.title);
    assert.equal(result.saved.messages.filter(message=>message.role==='user').length,2);assert.equal(result.saved.messages.filter(message=>message.role==='assistant').length,2);assert.equal(result.draft,'Bozza durante la risposta.');
  });

  await test('rename input enforces 120 characters and history actions remain distinct in both themes and collapsed mode',async()=>{
    await page(`(async()=>{await fixture.openRename('chat-rename-current');const input=document.getElementById('chat-rename-input');input.focus();input.select()})()`);
    await win.webContents.insertText('R'.repeat(140));
    const length=await page(`document.getElementById('chat-rename-input').value.length`);assert.equal(length,120);
    await page(`(async()=>{fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-dialog').open)})()`);
    for(const theme of ['light','dark']){
      const result=await page(`(async()=>{
        document.documentElement.dataset.theme=${JSON.stringify(theme)};const row=fixture.renameRow('chat-rename-current');row.scrollIntoView({block:'center'});await fixture.settle();
        const box=element=>{const rect=element.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,width:rect.width,height:rect.height}};
        const rename=row.querySelector('.chat-history-rename'),trash=row.querySelector('.chat-history-delete');return {row:box(row),open:box(row.querySelector('.chat-history-open')),rename:box(rename),trash:box(trash),icon:getComputedStyle(rename.querySelector('span')).maskImage,title:row.querySelector('.chat-history-title').textContent};
      })()`);
      assert.equal(result.title,'R'.repeat(120));assert.ok(result.rename.width>0&&result.rename.height>0&&result.trash.width>0&&result.trash.height>0);assert.notEqual(result.icon,'none');
      assert.ok(result.open.right<=result.rename.left+1);assert.ok(result.rename.right<=result.trash.left+1);assert.ok(result.trash.right<=result.row.right+1);assert.ok(result.rename.top>=result.row.top&&result.rename.bottom<=result.row.bottom);
      fs.writeFileSync(path.join(screenshotRoot,`YAAM-chat-rename-${theme}.png`),(await win.webContents.capturePage()).toPNG());
      const collapsed=await page(`(async()=>{const history=document.getElementById('chat-history');history.classList.add('is-collapsed');await fixture.settle();const visible=[...history.querySelectorAll('button')].filter(button=>{const rect=button.getBoundingClientRect();return rect.width>0&&rect.height>0}).map(button=>button.id);fixture.click('#chat-history-expand');await fixture.settle();return {visible,expanded:!history.classList.contains('is-collapsed')}})()`);
      assert.deepEqual(collapsed,{visible:['chat-history-expand'],expanded:true});
    }
    await page(`document.documentElement.dataset.theme='light'`);
  });


  await test('message menus expose Delete on bound text, code, math, image and error records alongside existing actions',async()=>{
    const messages=[{role:'user',content:'Testo da citare e mantenere.'},{role:'assistant',status:'complete',content:'```js\nconst delfino = 1;\n```'},{role:'assistant',status:'complete',content:'$$x^2+1$$'},{role:'assistant',status:'complete',content:'![Delfino]('+pixelImage+')'},{role:'assistant',status:'error',content:'Execution failed.\n\nErrore sintetico del provider.',answerText:''}];
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-delete-menus',{messages:${JSON.stringify(messages)}});
      fixture.messageMenu=async element=>{getSelection().removeAllRanges();element.scrollIntoView({block:'center'});await fixture.settle();const r=element.getBoundingClientRect();element.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:r.left+Math.min(8,r.width/2),clientY:r.top+Math.min(8,r.height/2)}));const menu=document.getElementById('chat-media-menu'),button=menu.querySelector('[data-chat-media-action="delete"]'),box=menu.getBoundingClientRect();return {actions:[...menu.querySelectorAll('button')].map(node=>node.getAttribute('aria-label')),role:button?.getAttribute('role'),icon:button?getComputedStyle(button.querySelector('span')).maskImage:null,visible:!menu.classList.contains('hidden'),bounded:box.left>=0&&box.right<=innerWidth&&box.top>=0&&box.bottom<=innerHeight};};
      const menus=[];for(const selector of ['.chat-msg--user .chat-bubble-text','pre code','.markdown-math','img.markdown-image','.chat-error'])menus.push(await fixture.messageMenu(document.querySelector('#chat-thread '+selector)));
      await fixture.quoteMenu('.chat-msg--user .chat-bubble-text','Testo da citare');const withQuote=[...document.querySelectorAll('#chat-media-menu button')].map(node=>node.getAttribute('aria-label'));
      getSelection().removeAllRanges();document.getElementById('chat-thread').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));const blankHidden=document.getElementById('chat-media-menu').classList.contains('hidden');
      const before=fixture.data.confirms.length;await fixture.messageMenu(document.querySelector('.chat-error'));fixture.click('#chat-media-menu [data-chat-media-action="delete"]');await fixture.until(()=>fixture.data.chats['chat-delete-menus'].messages.length===4);
      return {menus,withQuote,blankHidden,confirms:fixture.data.confirms.length-before,errorDeleted:!document.querySelector('.chat-error')};
    })()`);
    for(const menu of result.menus){assert.ok(menu.actions.includes('Elimina'));assert.equal(menu.role,'menuitem');assert.notEqual(menu.icon,'none');assert.equal(menu.visible,true);assert.equal(menu.bounded,true)}
    assert.ok(result.menus[2].actions.includes('Copia LaTeX'));assert.ok(result.menus[3].actions.includes('Salva immagine'));assert.ok(result.menus[3].actions.includes('Copia immagine'));assert.deepEqual(result.withQuote,['Copia','Cita','Modifica','Elimina']);assert.equal(result.blankHidden,true);assert.equal(result.confirms,1);assert.equal(result.errorDeleted,true);
  });

  await test('message Delete waits for confirmation and removes either role from disk and the next request', async () => {
    const id = 'chat-confirm-delete';
    const result = await page(`(async () => {
      const id = 'chat-confirm-delete';
      const messages = [
        {role: 'user', content: 'USER_PRIVATE_7F42', queueEntryId: 'original'},
        {role: 'assistant', content: 'ASSISTANT_PRIVATE_39C1', status: 'complete', queueEntryId: 'original'},
        {role: 'user', content: 'KEEP_NEIGHBOR_24', queueEntryId: 'neighbor'},
      ];
      const originalSave = YAAM.saveChat, originalConfirm = YAAM.confirm;
      const disk = YAAMRenderingFixture;
      const chat = {id, provider: 'claude', model: 'claude-a', messages,
        compaction: {through: 2, summary: 'USER_PRIVATE_7F42 and ASSISTANT_PRIVATE_39C1'}};
      const saved = await disk.persistChat(chat);
      if (!saved.ok) throw Error(JSON.stringify(saved));
      await fixture.openMentionChat(id, (await disk.loadChat(id)).chat);
      const decisions = [];
      YAAM.saveChat = async snapshot => {
        if (snapshot.id !== id) return originalSave(snapshot);
        const receipt = await disk.persistChat(snapshot);
        if (receipt.ok) await originalSave(snapshot);
        return receipt;
      };
      YAAM.confirm = (...args) => new Promise(resolve => decisions.push({args, resolve}));
      try {
        const remove = role => {
          document.querySelector('.chat-msg--' + role).dispatchEvent(new MouseEvent('contextmenu',
            {bubbles: true, cancelable: true, button: 2}));
          fixture.click('#chat-media-menu [data-chat-media-action="delete"]');
        };
        remove('user');
        await fixture.until(() => decisions.length === 1);
        decisions[0].resolve(false);
        await fixture.settle();
        const cancelled = (await disk.loadChat(id)).chat.messages;
        for (const [index, role] of ['user', 'assistant'].entries()) {
          remove(role);
          await fixture.until(() => decisions.length === index + 2);
          // The selected wrapper may be replaced behind the native dialog.
          YAAMChat.active().refreshLanguage();
          decisions.at(-1).resolve(true);
          await fixture.until(() => fixture.data.chats[id].messages.length === 2 - index);
        }
        const next = fixture.data.calls.length;
        fixture.enter('NEXT_REQUEST');
        await fixture.until(() => fixture.data.calls.length > next);
        const request = fixture.data.calls[next];
        fixture.finish(next, 'Fine.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return {cancelled, messages, confirmations: decisions.map(d => d.args), request};
      } finally { YAAM.saveChat = originalSave; YAAM.confirm = originalConfirm; }
    })()`);
    assert.deepEqual(result.cancelled, result.messages);
    assert.deepEqual(result.confirmations, Array(3).fill(['Delete', 'Delete this message?']));
    const transcript = fs.readFileSync(chatFile(linkedChatFolder, id), 'utf8');
    for (const value of [transcript, JSON.stringify(result.request)]) {
      assert.ok(!value.includes('USER_PRIVATE_7F42'));
      assert.ok(!value.includes('ASSISTANT_PRIVATE_39C1'));
      assert.ok(value.includes('KEEP_NEIGHBOR_24'));
    }
    assert.equal(result.request.historyVersion, 2);
  });

  await test('deleting one duplicate preserves the exact neighbor and deleting every message persists an empty chat and its title',async()=>{
    const result=await page(`(async()=>{
      const messages=[{role:'user',content:'Contenuto identico.',attachments:[{name:'Primo.txt',path:'/offline/Primo.txt'}]},{role:'user',content:'Contenuto identico.',attachments:[{name:'Secondo.txt',path:'/offline/Secondo.txt'}]},{role:'assistant',content:'Risposta da mantenere.',status:'complete'}];
      await fixture.openMentionChat('chat-delete-all',{title:'Titolo automatico da conservare',messages});fixture.input('Bozza invariata.');fixture.selectEffort(2);
      const before=fixture.renameDraft();await fixture.messageMenu(document.querySelectorAll('.chat-msg--user')[1]);fixture.click('#chat-media-menu [data-chat-media-action="delete"]');await fixture.until(()=>fixture.data.chats['chat-delete-all'].messages.length===2);
      const remaining=JSON.parse(JSON.stringify(fixture.data.chats['chat-delete-all'].messages)),after=fixture.renameDraft();
      while(document.querySelector('.chat-msg'))await window.YAAMChat.deleteMessage(document.querySelector('.chat-msg'));
      const saved=JSON.parse(JSON.stringify((await window.YAAM.loadChat('chat-delete-all')).chat));
      await fixture.openMentionChat('chat-delete-all-reloaded',{...saved,id:'chat-delete-all-reloaded'});
      return {before,after,remaining,expected:[messages[0],messages[2]],saved,reloaded:document.querySelectorAll('#chat-thread .chat-msg').length,history:fixture.renameRow('chat-delete-all').querySelector('.chat-history-title').textContent};
    })()`);
    assert.deepEqual(result.after,result.before);assert.deepEqual(result.remaining,result.expected);assert.deepEqual(result.saved.messages,[]);assert.equal(result.saved.title,'Titolo automatico da conservare');assert.equal(result.history,result.saved.title);assert.equal(result.reloaded,0);
  });

  await test('failed deletion rolls back messages and compaction, shows a retryable alert and excludes the removed content from future prompts',async()=>{
    const result=await page(`(async()=>{
      const messages=[{role:'user',content:'SECRETO_DA_ELIMINARE'},{role:'assistant',content:'Risposta iniziale.',status:'complete'},{role:'user',content:'Resta questo messaggio.'}];
      const compaction={through:2,summary:'SECRETO_DA_ELIMINARE, risposta iniziale.'};await fixture.openMentionChat('chat-delete-rollback',{title:'Rollback',messages,compaction});
      await fixture.messageMenu(document.querySelector('.chat-msg'));fixture.data.failNextSave=1;fixture.click('#chat-media-menu [data-chat-media-action="delete"]');await fixture.until(()=>Boolean(document.querySelector('.chat-error')));
      const rollback=JSON.parse(JSON.stringify(fixture.data.chats['chat-delete-rollback'])),alert=document.querySelector('.chat-error');
      const error={visible:Boolean(alert),text:alert?.textContent,role:alert?.getAttribute('role'),notDeletable:alert?!window.YAAMChat.canDeleteMessage(alert):false,restored:document.querySelectorAll('.chat-msg').length};
      await window.YAAMChat.deleteMessage(document.querySelector('.chat-msg'));const removed=JSON.parse(JSON.stringify(fixture.data.chats['chat-delete-rollback']));
      const index=fixture.data.calls.length;fixture.enter('Continua senza il testo eliminato.');await fixture.until(()=>fixture.data.calls.length===index+1);const prompt=fixture.data.calls[index].prompt;fixture.finish(index,'Risposta aggiornata.');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {rollback,messages,compaction,error,removed,prompt};
    })()`);
    assert.deepEqual(result.rollback.messages,result.messages);assert.deepEqual(result.rollback.compaction,result.compaction);assert.equal(result.error.visible,true);assert.equal(result.error.role,'alert');assert.equal(result.error.notDeletable,true);assert.equal(result.error.restored,3);assert.match(result.error.text,/Impossibile/);assert.equal(result.removed.messages.length,2);assert.ok(!result.removed.compaction);assert.doesNotMatch(result.prompt,/SECRETO_DA_ELIMINARE|Earlier conversation summary/);assert.match(result.prompt,/Resta questo messaggio/);
  });

  await test('deleting after a compacted prefix preserves its summary and invalidates context readings until the next request',async()=>{
    const result=await page(`(async()=>{
      const context={provider:'claude',model:'claude-a',used:8000,total:100000,usedKnown:true,totalEstimated:false};const compaction={through:2,summary:'Riassunto del prefisso conservato.'};
      await fixture.openMentionChat('chat-delete-suffix',{messages:[{role:'user',content:'Prefisso uno.'},{role:'assistant',status:'complete',content:'Prefisso due.'},{role:'user',content:'SUFFISSO_ELIMINATO'},{role:'assistant',status:'complete',content:'Risposta recente.',context}],compaction});
      await window.YAAMChat.deleteMessage(document.querySelectorAll('.chat-msg')[2]);const after=JSON.parse(JSON.stringify(fixture.data.chats['chat-delete-suffix'])),count=document.getElementById('chat-context-count').textContent;
      const compactIndex=fixture.data.calls.length;fixture.click('#chat-YAAM-compact');await fixture.until(()=>fixture.data.calls.length===compactIndex+1);fixture.context(compactIndex,{used:44000,total:100000});const compactCount=document.getElementById('chat-context-count').textContent;fixture.click('#chat-send');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));const stoppedCount=document.getElementById('chat-context-count').textContent;
      const index=fixture.data.calls.length;fixture.enter('Nuova richiesta.');await fixture.until(()=>fixture.data.calls.length===index+1);const prompt=fixture.data.calls[index].prompt;fixture.context(index,{used:77,total:100000});const nextCount=document.getElementById('chat-context-count').textContent;fixture.finish(index,'Nuova risposta.',{context:{used:80,total:100000,usedKnown:true,totalEstimated:false}});await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {after,compaction,count,compactCount,stoppedCount,prompt,nextCount,invalidated:fixture.data.chats['chat-delete-suffix'].contextInvalidated};
    })()`);
    assert.deepEqual(result.after.compaction,result.compaction);assert.equal(result.after.contextInvalidated,true);assert.match(result.count,/^— /);assert.match(result.compactCount,/^— /);assert.match(result.stoppedCount,/^— /);assert.match(result.prompt,/Earlier conversation summary/);assert.doesNotMatch(result.prompt,/SUFFISSO_ELIMINATO/);assert.match(result.nextCount,/^77 /);assert.notEqual(result.invalidated,true);
  });

  await test('deleting completed history during a normal run does not stop it or resurrect stale content and stale chat targets are ignored',async()=>{
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-delete-history-active',{messages:[{role:'user',content:'VECCHIO_TESTO_ELIMINATO'},{role:'assistant',status:'complete',content:'Risposta precedente.'}]});
      const index=fixture.data.calls.length,aborts=fixture.data.aborts.length;fixture.enter('Richiesta attiva.');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'Risposta parziale.');await fixture.settle();
      await window.YAAMChat.deleteMessage(document.querySelector('.chat-msg'));fixture.context(index,{used:9000,total:100000});const running=document.getElementById('chat-send').classList.contains('is-stop'),estimated=document.getElementById('chat-context-count').textContent;
      fixture.emit(index,' Risposta tardiva ancora valida.');fixture.finish(index,undefined,{context:{used:9100,total:100000,usedKnown:true,totalEstimated:false}});await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      const saved=JSON.parse(JSON.stringify(fixture.data.chats['chat-delete-history-active'])),stale=document.querySelector('.chat-msg');
      await fixture.openMentionChat('chat-delete-other',{messages:[{role:'user',content:'Altra chat intatta.'}]});await window.YAAMChat.deleteMessage(stale);
      return {running,estimated,aborts:fixture.data.aborts.length-aborts,saved,other:fixture.data.chats['chat-delete-other'].messages,original:fixture.data.chats['chat-delete-history-active'].messages};
    })()`);
    assert.equal(result.running,true);assert.equal(result.aborts,0);assert.match(result.estimated,/^— /);assert.doesNotMatch(JSON.stringify(result.saved.messages),/VECCHIO_TESTO_ELIMINATO/);assert.match(JSON.stringify(result.saved.messages),/Risposta tardiva ancora valida/);assert.equal(result.saved.contextInvalidated,true);assert.deepEqual(result.original,result.saved.messages);assert.deepEqual(result.other,[{role:'user',content:'Altra chat intatta.'}]);
  });

  await test('deleting either active turn stops its response, pauses the queue and prevents late output from restoring the deleted message',async()=>{
    for(const role of ['user','assistant']){
      const result=await page(`(async()=>{
        const id='chat-delete-active-'+${JSON.stringify(role)};await fixture.openMentionChat(id);
        const index=fixture.data.calls.length,aborts=fixture.data.aborts.length;fixture.enter('Utente attivo da controllare.');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'Assistente attivo parziale.');await fixture.settle();fixture.enter('Richiesta rimasta in coda.');fixture.input('Bozza da conservare.');
        const target=[...document.querySelectorAll('.chat-msg--'+${JSON.stringify(role)})].at(-1);await window.YAAMChat.deleteMessage(target);await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));fixture.emit(index,' CONTENUTO_TARDIVO_NON_VALIDO');await fixture.settle();
        const saved=JSON.parse(JSON.stringify(fixture.data.chats[id])),queued=fixture.queued(),draft=document.getElementById('chat-input').value;
        for(const text of fixture.queued())fixture.queueAction(text,'delete');return {saved,queued,draft,aborts:fixture.data.aborts.length-aborts,calls:fixture.data.calls.length-index,visible:document.getElementById('chat-thread').textContent};
      })()`);
      assert.equal(result.aborts,1);assert.equal(result.calls,1);assert.deepEqual(result.queued,['Richiesta rimasta in coda.']);assert.equal(result.draft,'Bozza da conservare.');assert.equal(result.saved.messages.filter(message=>message.role===role).length,0);assert.doesNotMatch(JSON.stringify(result.saved.messages)+result.visible,/CONTENUTO_TARDIVO_NON_VALIDO/);
    }
  });

  await test('deleting history during context compaction stops the compactor and preserves the unaffected summary',async()=>{
    const result=await page(`(async()=>{
      const compaction={through:2,summary:'Prefisso già compattato.'};await fixture.openMentionChat('chat-delete-compacting',{messages:[{role:'user',content:'Prefisso uno.'},{role:'assistant',content:'Prefisso due.',status:'complete'},{role:'user',content:'Messaggio recente. '+ 'Dettagli ripetuti. '.repeat(300)}],compaction});
      const index=fixture.data.calls.length,aborts=fixture.data.aborts.length;fixture.click('#chat-YAAM-compact');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'NUOVO_RIASSUNTO_NON_VALIDO');fixture.enter('Messaggio in coda durante compattazione.');
      await window.YAAMChat.deleteMessage([...document.querySelectorAll('.chat-msg')].at(-1));await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));const saved=JSON.parse(JSON.stringify(fixture.data.chats['chat-delete-compacting'])),queued=fixture.queued();for(const text of queued)fixture.queueAction(text,'delete');
      return {saved,compaction,queued,aborts:fixture.data.aborts.length-aborts,calls:fixture.data.calls.length-index};
    })()`);
    assert.equal(result.aborts,1);assert.equal(result.calls,1);assert.deepEqual(result.queued,['Messaggio in coda durante compattazione.']);assert.deepEqual(result.saved.compaction,result.compaction);assert.equal(result.saved.messages.length,2);assert.doesNotMatch(JSON.stringify(result.saved),/NUOVO_RIASSUNTO_NON_VALIDO/);
  });

  await test('a pending deletion holds dispatch and rollback invalidates usage for the reduced prompt through completion or another deletion',async()=>{
    for(const finishImmediately of [true,false]){
      const result=await page(`(async()=>{
        const id='chat-delete-save-race-'+${JSON.stringify(finishImmediately)},restoredText='MESSAGGIO_DA_RIPRISTINARE';
        await fixture.openMentionChat(id,{titleEdited:true,identifier:{word:'dolphin',suffix:'1'},messages:[{role:'user',content:restoredText},{role:'assistant',status:'complete',content:'Altra risposta precedente.'}]});
        const originalSave=window.YAAM.saveChat;let releaseSave,heldSnapshot;
        window.YAAM.saveChat=chat=>{if(chat.id===id&&!heldSnapshot){heldSnapshot=JSON.parse(JSON.stringify(chat));return new Promise(resolve=>{releaseSave=resolve})}return originalSave(chat)};
        try {
          const deleting=window.YAAMChat.deleteMessage(document.querySelector('.chat-msg'));await fixture.until(()=>Boolean(releaseSave));
          const index=fixture.data.calls.length;fixture.enter('Nuovo turno durante il salvataggio.');
          // The prompt is captured now. Dispatch waits for the running turn's
          // own checkpoint, queued behind the pending deletion.
          await fixture.until(()=>YAAMChat.active().chat.messages.at(-1)?.status==='running');
          await fixture.settle();
          const callsWhileSaving=fixture.data.calls.length-index;
          releaseSave({ok:false,errorKey:'Could not save the chat.'});const deletion=await deleting;
          await fixture.until(()=>fixture.data.calls.length===index+1);
          const reducedPrompt=fixture.data.calls[index].prompt;fixture.context(index,{used:500,total:100000});
          const reported=document.getElementById('chat-context-count').textContent;
          if(${JSON.stringify(finishImmediately)})fixture.finish(index,'Risposta dopo il ripristino.',{context:{used:510,total:100000,usedKnown:true,totalEstimated:false}});
          await fixture.until(()=>fixture.data.chats[id].contextInvalidated===true&&fixture.data.chats[id].messages.some(message=>message.content===restoredText));
          const rollback=JSON.parse(JSON.stringify(fixture.data.chats[id])),rollbackCount=document.getElementById('chat-context-count').textContent;
          let lateCount=rollbackCount;
          if(!${JSON.stringify(finishImmediately)}){
            // A rollback must not reuse an earlier history version. Otherwise a
            // second deletion would make the first run's old version match.
            await window.YAAMChat.deleteMessage(document.querySelector('.chat-msg--assistant'));
            fixture.context(index,{used:9000,total:100000});lateCount=document.getElementById('chat-context-count').textContent;
            fixture.finish(index,'Risposta dopo il ripristino.',{context:{used:9100,total:100000,usedKnown:true,totalEstimated:false}});
          }
          await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
          const persisted=JSON.parse(JSON.stringify(fixture.data.chats[id]));
          const freshIndex=fixture.data.calls.length;fixture.enter('Turno con la cronologia ripristinata.');await fixture.until(()=>fixture.data.calls.length===freshIndex+1);
          const freshPrompt=fixture.data.calls[freshIndex].prompt;fixture.context(freshIndex,{used:75,total:100000});const freshCount=document.getElementById('chat-context-count').textContent;
          fixture.finish(freshIndex,'Contesto nuovamente valido.',{context:{used:80,total:100000,usedKnown:true,totalEstimated:false}});await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
          return {heldSnapshot,callsWhileSaving,reducedPrompt,reported,deletion,rollback,rollbackCount,lateCount,persisted,freshPrompt,freshCount,finalInvalidated:fixture.data.chats[id].contextInvalidated};
        } finally {releaseSave?.({ok:false});window.YAAM.saveChat=originalSave;}
      })()`);
      assert.equal(result.callsWhileSaving,0);
      assert.equal(result.heldSnapshot.messages.length,1);assert.doesNotMatch(result.reducedPrompt,/MESSAGGIO_DA_RIPRISTINARE/);
      assert.match(result.reported,/^— /);assert.equal(result.deletion.ok,false);
      assert.equal(result.rollback.messages[0].content,'MESSAGGIO_DA_RIPRISTINARE');assert.equal(result.rollback.contextInvalidated,true);assert.match(result.rollbackCount,/^— /);assert.match(result.lateCount,/^— /);
      assert.equal(result.persisted.contextInvalidated,true);assert.equal(result.persisted.messages[0].content,'MESSAGGIO_DA_RIPRISTINARE');assert.match(result.freshPrompt,/MESSAGGIO_DA_RIPRISTINARE/);assert.match(result.freshCount,/^75 /);assert.notEqual(result.finalInvalidated,true);
    }
  });

  await test('history groups reasoning and tools closed while interleaved results stay visible and original content stays intact', async () => {
    win.setContentSize(1100,720);
    const fence = (language, code) => '```' + language + '\n' + code + '\n```';
    const thought = 'Controllo i dati senza modificare il risultato.\n\n' + fence('bash','echo bozza');
    const source = [
      '<<<YAAM_THINK>>>', thought, '<<<END_YAAM_THINK>>>',
      '<<<YAAM_TOOL:Controllo dati>>>', 'Dati verificati.', '<<<END_YAAM_TOOL>>>',
      '## Primo risultato\n\nIl documento è pronto.',
      '<<<YAAM_THINK>>>', 'Verifico anche la tabella.', '<<<END_YAAM_THINK>>>',
      '<<<YAAM_TOOL:Tabella>>>', 'Calcolo terminato.', '<<<END_YAAM_TOOL>>>',
      '## Risultato finale\n\n| Animale | Totale |\n| --- | ---: |\n| Delfino | 12 |\n\n' + fence('bash','echo risultato'),
    ].join('\n\n');
    const result = await page(`(async () => {
      document.documentElement.style.setProperty('--project-sidebar-width','200px');
      document.documentElement.style.setProperty('--chat-history-width','235px');
      document.getElementById('chat-history').classList.remove('is-collapsed');
      const messages=[{role:'user',content:'Mostra il documento e la tabella.'},{role:'assistant',provider:'grok',status:'complete',content:${JSON.stringify(source)}}];
      const calls=fixture.data.calls.length,saves=fixture.data.saveInputs.length;
      await fixture.openMentionChat('chat-activity-history',{title:'Risultati del delfino',messages});
      const bubble=document.querySelector('.chat-bubble-assistant'),group=bubble.querySelector('.chat-activity');
      const results=[...bubble.querySelectorAll(':scope > .markdown-body')];
      document.getElementById('chat-thread').scrollTop=0;await fixture.settle();
      return {groups:bubble.querySelectorAll('.chat-activity').length,label:group?.querySelector(':scope > summary').textContent,
        closed:[...bubble.querySelectorAll('details')].every(node=>!node.open),children:group?.querySelectorAll('.execution-thinking,.execution-tool').length,
        hiddenChildren:[...group.querySelectorAll('.execution-thinking,.execution-tool')].every(node=>!node.checkVisibility()),
        results:results.map(node=>({text:node.textContent,visible:node.checkVisibility(),insideActivity:Boolean(node.closest('.chat-activity'))})),
        original:JSON.stringify(fixture.data.chats['chat-activity-history'].messages)===JSON.stringify(messages),calls:fixture.data.calls.length-calls,saves:fixture.data.saveInputs.length-saves};
    })()`);
    assert.equal(result.groups,1);assert.equal(result.label,'Ragionamento e strumenti');assert.equal(result.children,4);
    assert.equal(result.closed,true);assert.equal(result.hiddenChildren,true);assert.equal(result.original,true);assert.equal(result.calls,0);assert.equal(result.saves,0);
    assert.equal(result.results.length,2);assert.match(result.results[0].text,/Primo risultato/);assert.match(result.results[1].text,/Risultato finale/);
    assert.ok(result.results.every(item=>item.visible&&!item.insideActivity));
    const closedPath=path.join(screenshotRoot,'YAAM-chat-activity-closed.png');
    fs.writeFileSync(closedPath,(await win.webContents.capturePage()).toPNG());
    const expanded=await page(`(async()=>{
      const bubble=document.querySelector('.chat-bubble-assistant'),group=bubble.querySelector('.chat-activity');
      group.querySelector(':scope > summary').click();group.querySelector('.execution-thinking > summary').click();await fixture.settle();
      const thought=group.querySelector('.markdown-code-block'),result=bubble.querySelector(':scope > .markdown-body:last-child .markdown-code-block');
      thought.querySelector('.markdown-code-copy').click();await fixture.settle();
      document.getElementById('chat-thread').scrollTop=0;await fixture.settle();
      return {open:group.open,childOpen:group.querySelector('.execution-thinking').open,visible:thought.checkVisibility(),copied:fixture.data.codesCopied.at(-1),
        thoughtRunnable:Boolean(window.YAAMChat.codeTarget(thought)),resultRunnable:Boolean(window.YAAMChat.codeTarget(result)),content:fixture.data.chats['chat-activity-history'].messages[1].content};
    })()`);
    assert.equal(expanded.open,true);assert.equal(expanded.childOpen,true);assert.equal(expanded.visible,true);assert.equal(expanded.copied,'echo bozza');
    assert.equal(expanded.thoughtRunnable,false);assert.equal(expanded.resultRunnable,true);assert.equal(expanded.content,source);
    const openPath=path.join(screenshotRoot,'YAAM-chat-activity-open.png');
    fs.writeFileSync(openPath,(await win.webContents.capturePage()).toPNG());
    process.stdout.write('SCREENSHOT '+closedPath+'\nSCREENSHOT '+openPath+'\n');
  });

  await test('live activity starts closed without stealing disclosure state, keeps manual choices through completion and resets on history selection',async()=>{
    const initial='<details open>\n<summary>Dettagli del risultato</summary>\n\nRisultato già disponibile.\n\n</details>';
    const activity='\n\n<<<YAAM_THINK>>>\nVerifico i dettagli.\n<<<END_YAAM_THINK>>>\n\n<<<YAAM_TOOL:Controllo>>>\nPrima verifica completa.\n<<<END_YAAM_TOOL>>>\n';
    const later='\n\n<<<YAAM_THINK>>>\nUltimo controllo.\n<<<END_YAAM_THINK>>>\n\n<<<YAAM_TOOL:Esportazione>>>\nFile creato.\n<<<END_YAAM_TOOL>>>\n\n## Conclusione\n\nPDF e Word disponibili.';
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-activity-live',{title:'Streaming compatto'});
      const index=fixture.data.calls.length;fixture.enter('Prepara i documenti.');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.emit(index,${JSON.stringify(initial)});await fixture.until(()=>document.querySelector('.chat-bubble-assistant .markdown-details'));
      const bubble=()=>document.querySelector('.chat-bubble-assistant');
      const state=()=>({group:bubble().querySelector('.chat-activity')?.open??null,result:bubble().querySelector('.markdown-details').open,
        children:[...bubble().querySelectorAll('.chat-activity .execution-fold')].map(node=>node.open)});
      const initialClosed=!bubble().querySelector('.markdown-details').open;
      bubble().querySelector('.markdown-details > summary').click();await fixture.settle();
      fixture.emit(index,${JSON.stringify(activity)});await fixture.until(()=>bubble().querySelector('.chat-activity .execution-tool'));
      const newGroup=state();bubble().querySelector('.chat-activity > summary').click();bubble().querySelector('.execution-thinking > summary').click();await fixture.settle();
      fixture.emit(index,${JSON.stringify(later)});await fixture.until(()=>bubble().querySelectorAll('.execution-tool').length===2);
      const appended=state();fixture.finish(index);await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      const finished=state(),stored=fixture.data.chats['chat-activity-live'].messages.find(message=>message.role==='assistant').content;
      const before=JSON.stringify(fixture.data.chats['chat-activity-live'].messages);
      await fixture.openMentionChat('chat-activity-other');fixture.click('[data-chat-id="chat-activity-live"] .chat-history-open');
      await fixture.until(()=>Boolean(document.querySelector('.chat-bubble-assistant .chat-activity')));
      const reopened=state(),allClosed=[...bubble().querySelectorAll('details')].every(node=>!node.open);
      return {initialClosed,newGroup,appended,finished,reopened,allClosed,stored,
        original:JSON.stringify(fixture.data.chats['chat-activity-live'].messages)===before,
        finalVisible:[...bubble().querySelectorAll(':scope > .markdown-body')].some(node=>node.textContent.includes('PDF e Word disponibili.')&&node.checkVisibility())};
    })()`);
    assert.equal(result.initialClosed,true);assert.deepEqual(result.newGroup,{group:false,result:true,children:[false,false]});
    assert.deepEqual(result.appended,{group:true,result:true,children:[true,false,false,false]});assert.deepEqual(result.finished,result.appended);
    assert.deepEqual(result.reopened,{group:false,result:false,children:[false,false,false,false]});assert.equal(result.allClosed,true);
    assert.equal(result.stored,initial+activity+later);assert.equal(result.original,true);assert.equal(result.finalVisible,true);
  });

  await page(`(() => {
    fixture.openQueueChat = async id => {
      fixture.click('[data-chat-id="' + id + '"] .chat-history-open');
      await fixture.until(() => YAAMChat.active()?.id === id && (YAAMChat.active().isRunning || !document.getElementById('chat-model').disabled));
    };
    fixture.queueSnapshot = () => ({
      entries:fixture.queued(),
      paused:document.getElementById('chat-queue-pause').getAttribute('aria-pressed')==='true',
      running:document.getElementById('chat-send').classList.contains('is-stop'),
      loading:document.querySelectorAll('.chat-thinking').length,
      provider:document.getElementById('chat-provider-label').textContent,
      context:document.getElementById('chat-context-count').textContent,
      text:document.getElementById('chat-thread').textContent,
    });
  })()`);

  await test('an empty Claude chat starts while Grok runs and each queue drains with its own context and provider', async () => {
    const result = await page(`(async () => {
      const grokId='chat-independent-grok';
      await fixture.openMentionChat(grokId,{provider:'grok',model:'grok-a',effort:'high'});
      const index=fixture.data.calls.length;
      fixture.enter('GROK_PRIVATE_INITIAL');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.emit(index,'GROK_PRIVATE_PARTIAL');fixture.context(index,{used:111,total:100000});
      fixture.enter('GROK_PRIVATE_QUEUED');
      const grokBefore=fixture.queueSnapshot();

      fixture.click('#chat-new');fixture.selectProvider('claude');
      await fixture.until(()=>!document.getElementById('chat-model').disabled);
      fixture.selectModel('claude-b');fixture.selectEffort(1);
      const empty=fixture.queueSnapshot();
      fixture.enter('CLAUDE_PRIVATE_INITIAL');await fixture.until(()=>fixture.data.calls.length===index+2);
      await fixture.until(()=>Boolean(document.querySelector('.chat-history-item.is-current')));
      const claudeId=document.querySelector('.chat-history-item.is-current').dataset.chatId;
      fixture.emit(index+1,'CLAUDE_PRIVATE_PARTIAL');fixture.context(index+1,{used:222,total:200000});
      fixture.enter('CLAUDE_PRIVATE_QUEUED');fixture.enter('CLAUDE_PRIVATE_DELETE');
      fixture.queueAction('CLAUDE_PRIVATE_QUEUED','edit');fixture.enter('CLAUDE_PRIVATE_QUEUED_EDITED');
      fixture.queueAction('CLAUDE_PRIVATE_DELETE','delete');await fixture.settle();
      const claudeBefore=fixture.queueSnapshot();

      await fixture.openQueueChat(grokId);const reopenedGrok=fixture.queueSnapshot();
      fixture.context(index+1,{used:333,total:200000});fixture.emit(index+1,' CLAUDE_PRIVATE_HIDDEN');
      await fixture.settle();const grokAfterForeign=fixture.queueSnapshot();
      await fixture.openQueueChat(claudeId);const reopenedClaude=fixture.queueSnapshot();
      fixture.emit(index,' GROK_PRIVATE_HIDDEN');fixture.context(index,{used:444,total:100000});
      fixture.finish(index,'GROK_PRIVATE_FINISHED',{context:{used:445,total:100000,usedKnown:true,totalEstimated:false}});
      await fixture.until(()=>fixture.data.calls.length===index+3);
      const claudeAfterGrokFinish=fixture.queueSnapshot(),grokNext=fixture.data.calls[index+2];
      fixture.finish(index+2,'GROK_PRIVATE_QUEUED_FINISHED');
      fixture.finish(index+1,'CLAUDE_PRIVATE_FINISHED',{context:{used:334,total:200000,usedKnown:true,totalEstimated:false}});
      await fixture.until(()=>fixture.data.calls.length===index+4);
      const claudeNext=fixture.data.calls[index+3];fixture.finish(index+3,'CLAUDE_PRIVATE_QUEUED_FINISHED');
      await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      const claudeFinal=fixture.queueSnapshot();await fixture.openQueueChat(grokId);const grokFinal=fixture.queueSnapshot();
      return {grokId,claudeId,grokBefore,empty,claudeBefore,reopenedGrok,grokAfterForeign,reopenedClaude,claudeAfterGrokFinish,claudeFinal,grokFinal,
        calls:fixture.data.calls.slice(index),grokNext,claudeNext,
        grokSaved:fixture.data.chats[grokId],claudeSaved:fixture.data.chats[claudeId]};
    })()`);
    assert.deepEqual(result.grokBefore.entries,['GROK_PRIVATE_QUEUED']);
    assert.deepEqual(result.empty.entries,[]);assert.equal(result.empty.running,false);assert.equal(result.empty.loading,0);
    assert.deepEqual(result.claudeBefore.entries,['CLAUDE_PRIVATE_QUEUED_EDITED']);assert.equal(result.claudeBefore.running,true);assert.equal(result.claudeBefore.loading,1);
    assert.deepEqual(result.reopenedGrok.entries,['GROK_PRIVATE_QUEUED']);assert.equal(result.reopenedGrok.running,true);
    assert.match(result.reopenedGrok.context,/^111 /);assert.equal(result.grokAfterForeign.context,result.reopenedGrok.context);
    assert.doesNotMatch(result.grokAfterForeign.text,/CLAUDE_PRIVATE/);
    assert.deepEqual(result.reopenedClaude.entries,['CLAUDE_PRIVATE_QUEUED_EDITED']);assert.match(result.reopenedClaude.context,/^333 /);
    assert.match(result.reopenedClaude.text,/CLAUDE_PRIVATE_HIDDEN/);
    assert.equal(result.claudeAfterGrokFinish.running,true);assert.equal(result.claudeAfterGrokFinish.loading,1);assert.match(result.claudeAfterGrokFinish.context,/^333 /);
    assert.doesNotMatch(result.claudeAfterGrokFinish.text,/GROK_PRIVATE/);
    assert.deepEqual(result.calls.map(call=>[call.conversationId,call.provider,call.model,call.effort]),[
      [result.grokId,'grok','grok-a','high'],[result.claudeId,'claude','claude-b','max'],
      [result.grokId,'grok','grok-a','high'],[result.claudeId,'claude','claude-b','max'],
    ]);
    assert.match(result.grokNext.prompt,/GROK_PRIVATE_INITIAL/);assert.match(result.grokNext.prompt,/GROK_PRIVATE_FINISHED/);assert.match(result.grokNext.prompt,/GROK_PRIVATE_QUEUED/);assert.doesNotMatch(result.grokNext.prompt,/CLAUDE_PRIVATE/);
    assert.match(result.claudeNext.prompt,/CLAUDE_PRIVATE_FINISHED/);assert.match(result.claudeNext.prompt,/CLAUDE_PRIVATE_QUEUED_EDITED/);assert.doesNotMatch(result.claudeNext.prompt,/GROK_PRIVATE|CLAUDE_PRIVATE_DELETE/);
    for(const state of [result.claudeFinal,result.grokFinal]){assert.deepEqual(state.entries,[]);assert.equal(state.running,false);assert.equal(state.loading,0);}
    assert.doesNotMatch(JSON.stringify(result.grokSaved),/CLAUDE_PRIVATE/);assert.doesNotMatch(JSON.stringify(result.claudeSaved),/GROK_PRIVATE|CLAUDE_PRIVATE_DELETE/);
    assert.equal(result.grokSaved.messages.length,4);assert.equal(result.claudeSaved.messages.length,4);
  });

  await test('force-send, Stop, pause and resume target only the selected conversation', async () => {
    // Send now injects the entry into the active response of its own chat as a
    // follow-up (see the force-send test above); it neither aborts nor starts a request.
    const result=await page(`(async()=>{
      const grokId='chat-independent-stop-grok',claudeId='chat-independent-stop-claude',index=fixture.data.calls.length,aborts=fixture.data.aborts.length,followups=fixture.data.followups.length;
      await fixture.openMentionChat(grokId,{provider:'grok',model:'grok-a',effort:'low'});
      fixture.enter('GROK_STOP_INITIAL');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.enter('GROK_STOP_QUEUED');
      await fixture.openMentionChat(claudeId);fixture.enter('CLAUDE_STOP_INITIAL');await fixture.until(()=>fixture.data.calls.length===index+2);
      fixture.enter('CLAUDE_STOP_QUEUED');fixture.enter('CLAUDE_STOP_URGENT');await fixture.settle();const sendDisabled=document.querySelector('.chat-queue-icon--send').parentElement.disabled;
      fixture.queueAction('CLAUDE_STOP_URGENT','send');
      await fixture.until(()=>!fixture.queued().includes('CLAUDE_STOP_URGENT'));
      const afterForce={aborts:fixture.data.aborts.slice(aborts),sendDisabled,followups:fixture.data.followups.length-followups,calls:fixture.data.calls.length-index,queued:fixture.queued()};
      fixture.click('#chat-send');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      const pausedClaude=fixture.queueSnapshot();await fixture.openQueueChat(grokId);const grokUnaffected=fixture.queueSnapshot();
      fixture.finish(index,'GROK_STOP_FINISHED');await fixture.until(()=>fixture.data.calls.length===index+3);
      await fixture.openQueueChat(claudeId);const reopenedClaude=fixture.queueSnapshot();
      fixture.click('#chat-queue-pause');await fixture.until(()=>fixture.data.calls.length===index+4);
      const resumedClaude=fixture.queueSnapshot(),calls=fixture.data.calls.slice(index),afterStop=fixture.data.aborts.slice(aborts);
      fixture.finish(index+3,'CLAUDE_RESUMED_FINISHED');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      await fixture.openQueueChat(grokId);const stillRunningGrok=fixture.queueSnapshot();fixture.finish(index+2,'GROK_STOP_QUEUED_FINISHED');
      await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {grokId,claudeId,afterForce,afterStop,pausedClaude,grokUnaffected,reopenedClaude,resumedClaude,stillRunningGrok,calls};
    })()`);
    assert.deepEqual(result.afterForce.aborts,[]);assert.equal(result.afterForce.calls,2);assert.deepEqual(result.afterForce.queued,['CLAUDE_STOP_QUEUED']);
    assert.equal(result.afterForce.sendDisabled,false);assert.equal(result.afterForce.followups,1);
    assert.deepEqual(result.afterStop,[result.calls[1].requestId]);
    assert.equal(result.pausedClaude.paused,true);assert.equal(result.pausedClaude.running,false);assert.deepEqual(result.pausedClaude.entries,['CLAUDE_STOP_QUEUED']);
    assert.equal(result.grokUnaffected.paused,false);assert.equal(result.grokUnaffected.running,true);assert.deepEqual(result.grokUnaffected.entries,['GROK_STOP_QUEUED']);
    assert.equal(result.reopenedClaude.paused,true);assert.deepEqual(result.reopenedClaude.entries,['CLAUDE_STOP_QUEUED']);
    assert.equal(result.resumedClaude.paused,false);assert.equal(result.resumedClaude.running,true);assert.deepEqual(result.resumedClaude.entries,[]);assert.equal(result.stillRunningGrok.running,true);
    assert.deepEqual(result.calls.map(call=>call.conversationId),[result.grokId,result.claudeId,result.grokId,result.claudeId]);
    assert.match(result.calls[2].prompt,/GROK_STOP_QUEUED/);assert.match(result.calls[3].prompt,/CLAUDE_STOP_QUEUED/);
  });

  await test('deleting a background chat stops only its own process and discards only its pending queue', async () => {
    const result=await page(`(async()=>{
      const open = async (id,extra={}) => {
        fixture.data.chats[id] = {id,title:id,provider:'claude',model:'gpt-5.4',effort:'medium',messages:[],...extra};
        YAAMChat.show();
        await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
      };
      const grokId='chat-independent-delete-grok',claudeId='chat-independent-delete-claude',index=fixture.data.calls.length,aborts=fixture.data.aborts.length;
      await open(grokId,{provider:'grok',model:'grok-a',effort:'low'});
      fixture.enter('GROK_DELETE_INITIAL');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.enter('GROK_DELETE_QUEUED');
      await open(claudeId);fixture.enter('CLAUDE_KEEP_INITIAL');await fixture.until(()=>fixture.data.calls.length===index+2);fixture.enter('CLAUDE_KEEP_QUEUED');
      fixture.click('[data-chat-id="'+grokId+'"] .chat-history-delete');
      await fixture.until(()=>!fixture.data.chats[grokId]&&!document.querySelector('[data-chat-id="'+grokId+'"]'));
      fixture.emit(index,'GROK_DELETE_LATE');fixture.context(index,{used:99999,total:100000});await fixture.settle();
      const afterDelete=fixture.queueSnapshot(),selected=document.querySelector('.chat-history-item.is-current')?.dataset.chatId;
      fixture.emit(index+1,'CLAUDE_KEEP_PARTIAL');fixture.finish(index+1,'CLAUDE_KEEP_FINISHED');await fixture.until(()=>fixture.data.calls.length===index+3);
      fixture.finish(index+2,'CLAUDE_KEEP_QUEUE_FINISHED');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {grokId,claudeId,selected,afterDelete,aborts:fixture.data.aborts.slice(aborts),calls:fixture.data.calls.slice(index),deleted:!fixture.data.chats[grokId],saved:fixture.data.chats[claudeId]};
    })()`);
    assert.equal(result.selected,result.claudeId);assert.equal(result.deleted,true);assert.deepEqual(result.aborts,[result.calls[0].requestId]);
    assert.equal(result.afterDelete.running,true);assert.equal(result.afterDelete.paused,false);assert.deepEqual(result.afterDelete.entries,['CLAUDE_KEEP_QUEUED']);assert.doesNotMatch(result.afterDelete.text,/GROK_DELETE/);
    assert.deepEqual(result.calls.map(call=>call.conversationId),[result.grokId,result.claudeId,result.claudeId]);assert.doesNotMatch(JSON.stringify(result.calls.slice(1))+JSON.stringify(result.saved),/GROK_DELETE/);
    assert.match(result.calls[2].prompt,/CLAUDE_KEEP_QUEUED/);assert.equal(result.saved.messages.length,4);
  });

  await test('context compaction can run in an idle chat while another chat generates and its queue waits only for that compactor', async () => {
    const result=await page(`(async()=>{
      const grokId='chat-independent-compact-grok',claudeId='chat-independent-compact-claude',index=fixture.data.calls.length,aborts=fixture.data.aborts.length;
      await fixture.openMentionChat(grokId,{provider:'grok',model:'grok-a',effort:'high'});
      fixture.enter('GROK_COMPACT_ACTIVE');await fixture.until(()=>fixture.data.calls.length===index+1);fixture.enter('GROK_COMPACT_QUEUED');
      await fixture.openMentionChat(claudeId,{messages:[{role:'user',content:'CLAUDE_COMPACT_HISTORY '+ 'Dettaglio lungo. '.repeat(300)},{role:'assistant',status:'complete',content:'CLAUDE_COMPACT_RESULT '+ 'Spiegazione lunga. '.repeat(300)}]});
      const available=!document.getElementById('chat-YAAM-compact').disabled;
      fixture.click('#chat-YAAM-compact');await fixture.until(()=>fixture.data.calls.length===index+2);
      fixture.enter('CLAUDE_AFTER_COMPACT');const compacting=fixture.queueSnapshot();
      await fixture.openQueueChat(grokId);const grokDuring=fixture.queueSnapshot();
      fixture.context(index+1,{used:4567,total:200000});fixture.emit(index+1,'CLAUDE_SUMMARY_DRAFT');
      fixture.finish(index+1,'CLAUDE_COMPACT_SUMMARY');await fixture.until(()=>fixture.data.calls.length===index+3);
      const grokAfter=fixture.queueSnapshot(),compact=fixture.data.calls[index+1],next=fixture.data.calls[index+2];
      fixture.finish(index+2,'CLAUDE_AFTER_COMPACT_FINISHED');
      fixture.finish(index,'GROK_COMPACT_FINISHED');await fixture.until(()=>fixture.data.calls.length===index+4);
      fixture.finish(index+3,'GROK_COMPACT_QUEUE_FINISHED');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      await fixture.openQueueChat(claudeId);const claudeFinal=fixture.queueSnapshot();
      return {grokId,claudeId,available,compacting,grokDuring,grokAfter,claudeFinal,compact,next,aborts:fixture.data.aborts.length-aborts,calls:fixture.data.calls.slice(index),saved:fixture.data.chats[claudeId]};
    })()`);
    assert.equal(result.available,true);assert.equal(result.compacting.running,true);assert.deepEqual(result.compacting.entries,['CLAUDE_AFTER_COMPACT']);
    for(const state of [result.grokDuring,result.grokAfter]){assert.equal(state.running,true);assert.deepEqual(state.entries,['GROK_COMPACT_QUEUED']);assert.doesNotMatch(state.text,/CLAUDE_/);}
    assert.equal(result.grokAfter.context,result.grokDuring.context);assert.equal(result.aborts,0);
    assert.deepEqual([result.compact.conversationId,result.compact.provider,result.compact.model,result.compact.effort],[result.claudeId,'claude','claude-a','medium']);
    assert.match(result.compact.prompt,/CLAUDE_COMPACT_HISTORY/);assert.doesNotMatch(result.compact.prompt,/GROK_COMPACT/);
    assert.match(result.next.prompt,/CLAUDE_COMPACT_SUMMARY/);assert.match(result.next.prompt,/CLAUDE_AFTER_COMPACT/);assert.doesNotMatch(result.next.prompt,/GROK_COMPACT|CLAUDE_SUMMARY_DRAFT/);
    assert.deepEqual(result.calls.map(call=>call.conversationId),[result.grokId,result.claudeId,result.claudeId,result.grokId]);assert.equal(result.saved.compaction.summary,'CLAUDE_COMPACT_SUMMARY');
    assert.equal(result.claudeFinal.running,false);assert.deepEqual(result.claudeFinal.entries,[]);
  });

  await test('the minimap lists only this chat’s user messages and jumps to distinct messages even with repeated text', async () => {
    win.setContentSize(1320,760);
    const result=await page(`(async()=>{
      document.documentElement.style.setProperty('--project-sidebar-width','200px');
      document.documentElement.style.setProperty('--chat-history-width','235px');
      document.getElementById('chat-history').classList.remove('is-collapsed');
      const userTexts=Array.from({length:18},(_,i)=>i===2||i===11?'Richiesta ripetuta':i===5?'<svg onload="alert(1)"> testo letterale':'Richiesta '+(i+1)+' per il delfino');
      const messages=userTexts.flatMap((content,i)=>[
        {role:'user',content},
        {role:'assistant',status:'complete',content:'Risposta '+(i+1)+'\\n\\n'+('Spiegazione del risultato. '.repeat(35))},
        ...(i===4?[{role:'assistant',status:'error',content:'Errore simulato per il test.'}]:[]),
      ]);
      await fixture.openMentionChat('chat-minimap-history',{messages});
      await fixture.settle();
      const nav=document.getElementById('chat-minimap'),thread=document.getElementById('chat-thread');
      const buttons=()=>[...nav.querySelectorAll('.chat-minimap-item')];
      const target=button=>document.getElementById(button.getAttribute('aria-controls'));
      const entries=buttons().map(button=>({text:button.querySelector('.chat-minimap-text')?.textContent,
        number:button.querySelector('.chat-minimap-number')?.textContent,target:button.getAttribute('aria-controls'),
        actual:target(button)?.querySelector('.chat-bubble-text')?.textContent,user:target(button)?.classList.contains('chat-msg--user'),
        label:button.getAttribute('aria-label')||button.textContent}));
      const history=document.getElementById('chat-history-list'),historyScroll=history.scrollTop,pageScroll=scrollY;
      const jumps=[];
      for(const index of [0,11,2]){
        buttons()[index].click();
        await fixture.until(()=>{
          const top=target(buttons()[index]).getBoundingClientRect().top-thread.getBoundingClientRect().top;
          return top>=-2&&top<=40&&buttons()[index].getAttribute('aria-current')==='location';
        });
        const rect=target(buttons()[index]).getBoundingClientRect();
        jumps.push({index,scroll:thread.scrollTop,top:rect.top-thread.getBoundingClientRect().top,
          current:buttons().filter(button=>button.getAttribute('aria-current')==='location').map(button=>buttons().indexOf(button))});
      }
      return {userTexts,entries,jumps,visible:nav.checkVisibility(),label:nav.textContent,
        markup:nav.querySelectorAll('script,[onload]').length,historyUnchanged:history.scrollTop===historyScroll,pageUnchanged:scrollY===pageScroll,
        saved:JSON.stringify(fixture.data.chats['chat-minimap-history'].messages)===JSON.stringify(messages)};
    })()`);
    assert.equal(result.visible,true);assert.match(result.label,/I tuoi messaggi/);assert.equal(result.entries.length,18);
    assert.deepEqual(result.entries.map(item=>item.text),result.userTexts);assert.deepEqual(result.entries.map(item=>item.number.trim()),result.userTexts.map((_,i)=>String(i+1)));
    assert.equal(new Set(result.entries.map(item=>item.target)).size,18);
    for(const entry of result.entries){assert.equal(entry.user,true);assert.equal(entry.actual,entry.text);assert.ok(entry.label.includes(entry.text));}
    assert.equal(result.markup,0);assert.equal(result.saved,true);assert.equal(result.historyUnchanged,true);assert.equal(result.pageUnchanged,true);
    assert.ok(result.jumps[1].scroll>result.jumps[2].scroll+100);assert.ok(result.jumps[2].scroll>result.jumps[0].scroll+100);
    for(const jump of result.jumps)assert.deepEqual(jump.current,[jump.index]);
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-minimap-wide.png'),(await win.webContents.capturePage()).toPNG());
  });

  await test('the minimap follows chat selection and deletion and adds queued messages only once dispatched', async () => {
    const result=await page(`(async()=>{
      const texts=()=>[...document.querySelectorAll('#chat-minimap-list .chat-minimap-text')].map(node=>node.textContent);
      const visible=()=>document.getElementById('chat-minimap').checkVisibility();
      await fixture.openMentionChat('chat-minimap-other',{messages:[{role:'user',content:'Messaggio altra chat'},{role:'assistant',status:'complete',content:'Risposta altra chat'}]});
      const other=texts();fixture.click('#chat-new');await fixture.settle();const empty={texts:texts(),visible:visible()};
      await fixture.openQueueChat('chat-minimap-history');const restored=texts();
      await window.YAAMChat.deleteMessage(document.querySelectorAll('.chat-msg--user')[2]);await fixture.settle();
      const deleted=texts(),buttons=[...document.querySelectorAll('#chat-minimap-list .chat-minimap-item')];
      const validTargets=buttons.every(button=>document.getElementById(button.getAttribute('aria-controls'))?.classList.contains('chat-msg--user'));
      await fixture.openQueueChat('chat-minimap-other');
      await window.YAAMChat.deleteMessage(document.querySelector('.chat-msg--user'));await fixture.settle();
      const noUsers={texts:texts(),visible:visible(),assistant:Boolean(document.querySelector('.chat-msg--assistant'))};
      await fixture.openMentionChat('chat-minimap-queue');const index=fixture.data.calls.length;
      fixture.enter('Messaggio minimappa in corso');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.enter('Messaggio minimappa in attesa');await fixture.settle();
      const waiting={texts:texts(),queue:fixture.queued()};
      fixture.emit(index,'Risposta in streaming');await fixture.settle();const streaming=texts();
      fixture.finish(index,'Risposta completata');await fixture.until(()=>fixture.data.calls.length===index+2);
      const dispatched={texts:texts(),queue:fixture.queued()};fixture.finish(index+1,'Seconda risposta completata');
      await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {other,empty,restored,deleted,validTargets,noUsers,waiting,streaming,dispatched,final:texts()};
    })()`);
    assert.deepEqual(result.other,['Messaggio altra chat']);assert.deepEqual(result.empty,{texts:[],visible:false});assert.equal(result.restored.length,18);
    const expected=result.restored.filter((_,i)=>i!==2);assert.deepEqual(result.deleted,expected);assert.equal(result.validTargets,true);
    assert.deepEqual(result.noUsers,{texts:[],visible:false,assistant:true});assert.deepEqual(result.waiting,{texts:['Messaggio minimappa in corso'],queue:['Messaggio minimappa in attesa']});
    assert.deepEqual(result.streaming,result.waiting.texts);assert.deepEqual(result.dispatched,{texts:['Messaggio minimappa in corso','Messaggio minimappa in attesa'],queue:[]});assert.deepEqual(result.final,result.dispatched.texts);
  });

  await test('minimap navigation wins over a simultaneous streamed chunk or response completion', async () => {
    for(const event of ['stream','finish']){
      const result=await page(`(async()=>{
        const messages=Array.from({length:8},(_,i)=>[{role:'user',content:'Richiesta storica '+(i+1)},
          {role:'assistant',status:'complete',content:'Risposta storica '+(i+1)+'\\n\\n'+('Dettaglio storico. '.repeat(70))}]).flat();
        await fixture.openMentionChat('chat-minimap-race-'+${JSON.stringify(event)},{messages});
        const index=fixture.data.calls.length;fixture.enter('Richiesta attualmente in corso');
        await fixture.until(()=>fixture.data.calls.length===index+1);
        fixture.emit(index,'Risposta parziale. '+('Nuovo dettaglio. '.repeat(80)));await fixture.settle();
        const thread=document.getElementById('chat-thread');thread.scrollTop=thread.scrollHeight;await fixture.settle();
        const selected=()=>document.querySelectorAll('#chat-minimap-list .chat-minimap-item')[2];
        const target=()=>document.getElementById(selected().getAttribute('aria-controls'));
        const before=thread.scrollTop;
        try {
          selected().click();
          if(${JSON.stringify(event)}==='stream')fixture.emit(index,' Testo arrivato nello stesso istante del click.');
          else fixture.finish(index,'Risposta terminata nello stesso istante del click.');
          await fixture.until(()=>{
            const top=target().getBoundingClientRect().top-thread.getBoundingClientRect().top;
            return top>=-2&&top<=40&&selected().getAttribute('aria-current')==='location';
          });
          return {before,after:thread.scrollTop,text:target().querySelector('.chat-bubble-text').textContent};
        } finally {
          fixture.finish(index,'Risposta del test completata');
          await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
        }
      })()`);
      assert.ok(result.after<result.before-100,event+' should jump away from the live response');assert.equal(result.text,'Richiesta storica 3');
    }
  });

  await test('the minimap reserves a narrow clickable rail without overlapping messages, history or composer', async () => {
    win.setContentSize(1000,600);
    try {
      const result=await page(`(async()=>{
        document.documentElement.style.setProperty('--project-sidebar-width','1000px');
        document.documentElement.style.setProperty('--chat-history-width','1000px');
        document.getElementById('chat-history').classList.remove('is-collapsed');
        await fixture.openQueueChat('chat-minimap-history');
        await new Promise(resolve=>setTimeout(resolve,220));await fixture.settle();
        const rect=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
        const measure=()=>({view:rect('#chat-view'),thread:rect('#chat-thread'),nav:rect('#chat-minimap'),history:rect('#chat-history'),composer:rect('.chat-composer'),
          overflow:document.getElementById('chat-view').scrollWidth>document.getElementById('chat-view').clientWidth+1,
          items:[...document.querySelectorAll('.chat-minimap-item')].map(button=>({width:button.getBoundingClientRect().width,height:button.getBoundingClientRect().height,label:button.getAttribute('aria-label')||button.textContent}))});
        const expanded=measure(),first=document.querySelector('.chat-minimap-item');first.click();
        await fixture.until(()=>first.getAttribute('aria-current')==='location'&&document.getElementById(first.getAttribute('aria-controls')).getBoundingClientRect().top-document.getElementById('chat-thread').getBoundingClientRect().top<=40);
        document.getElementById('chat-history').classList.add('is-collapsed');await new Promise(resolve=>setTimeout(resolve,220));await fixture.settle();
        const collapsed=measure();document.getElementById('chat-history').classList.remove('is-collapsed');await fixture.settle();
        return {expanded,collapsed};
      })()`);
      for(const [name,item] of Object.entries(result)){
        assert.equal(item.overflow,false,name);assert.ok(item.thread.width>=220,name+' thread still readable');
        assert.ok(item.nav.left>=item.thread.right-1,name+' navigation overlaps messages');assert.ok(item.nav.right<=item.history.left+1,name+' navigation overlaps history');
        assert.ok(item.nav.top>=item.thread.top-1&&item.nav.bottom<=item.composer.top+1,name+' navigation overlaps composer');
        assert.ok(item.nav.width>24,name+' navigation width');if(name==='expanded')assert.ok(item.nav.width<100,name+' compact rail width');
        assert.ok(item.items.every(button=>button.width>=24&&button.height>=24&&button.label.trim()),name+' accessible clickable entries');
      }
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-minimap-narrow.png'),(await win.webContents.capturePage()).toPNG());
    } finally {
      win.setContentSize(1100,720);
      await page(`document.documentElement.style.setProperty('--project-sidebar-width','200px');document.documentElement.style.setProperty('--chat-history-width','235px');document.getElementById('chat-history').classList.remove('is-collapsed');`);
    }
  });

  await page(`(() => {
    fixture.promptHistoryKey = (key, options = {}) => {
      const event = new KeyboardEvent('keydown', {key,bubbles:true,cancelable:true,...options});
      document.getElementById('chat-input').dispatchEvent(event);
      return event.defaultPrevented;
    };
    fixture.promptSnapshot = () => {
      const input=document.getElementById('chat-input');
      return {text:input.value,start:input.selectionStart,end:input.selectionEnd,direction:input.selectionDirection};
    };
  })()`);

  await test('prompt history recalls only sent user messages, including duplicate and multiline prompts, and restores the draft cursor', async () => {
    const messages=[
      {role:'user',content:'Primo messaggio'},
      {role:'assistant',status:'complete',content:'Una risposta da escludere'},
      {role:'user',content:'Messaggio ripetuto'},
      {role:'user',content:'Messaggio intermedio'},
      {role:'assistant',status:'error',content:'Un errore da escludere'},
      {role:'user',content:'Messaggio ripetuto'},
      {role:'user',content:'Ultimo messaggio\ncon una seconda riga'},
    ];
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-prompt-history-order',{messages:${JSON.stringify(messages)}});
      const calls=fixture.data.calls.length,input=document.getElementById('chat-input');
      fixture.input('Bozza originale\\ncon una seconda riga');input.setSelectionRange(4,4);
      const draft=fixture.promptSnapshot(),up=[],down=[],handled=[];
      for(let i=0;i<6;i++){handled.push(fixture.promptHistoryKey('ArrowUp'));up.push(input.value);}
      for(let i=0;i<5;i++){handled.push(fixture.promptHistoryKey('ArrowDown'));down.push(input.value);}
      const restored=fixture.promptSnapshot(),idleDown=fixture.promptHistoryKey('ArrowDown');
      return {draft,up,down,handled,restored,idleDown,calls:fixture.data.calls.length-calls,messages:fixture.data.chats['chat-prompt-history-order'].messages};
    })()`);
    assert.deepEqual(result.up,['Ultimo messaggio\ncon una seconda riga','Messaggio ripetuto','Messaggio intermedio','Messaggio ripetuto','Primo messaggio','Primo messaggio']);
    assert.deepEqual(result.down,['Messaggio ripetuto','Messaggio intermedio','Messaggio ripetuto','Ultimo messaggio\ncon una seconda riga',result.draft.text]);
    assert.equal(result.handled.every(Boolean),true);assert.deepEqual(result.restored,result.draft);assert.equal(result.idleDown,false);
    assert.equal(result.calls,0);assert.deepEqual(result.messages,messages);
  });

  await test('prompt history restores immutable quote metadata separately from editable text and preserves the original quote draft',async()=>{
    const quote='Una citazione precedente.\nSeconda riga.';
    const whitespaceQuote='Una citazione con spazio finale. \n\n';
    const result=await page(`(async()=>{
      const messages=[{role:'user',content:'Vecchio messaggio senza metadata'},{role:'user',content:${JSON.stringify(asQuote(quote)+'Spiega questa citazione.')},promptText:'Spiega questa citazione.',quotes:[${JSON.stringify(quote)}]}];
      await fixture.openMentionChat('chat-quote-history',{messages});const input=document.getElementById('chat-input'),calls=fixture.data.calls.length;
      fixture.input('Bozza corrente');input.setSelectionRange(2,2);window.YAAMChat.composeQuote('Citazione della bozza da conservare');
      const snapshot=()=>({...fixture.promptSnapshot(),quotes:fixture.quotes()});const draft=snapshot();
      fixture.promptHistoryKey('ArrowUp');const recalled=snapshot();fixture.promptHistoryKey('ArrowUp');const legacy=snapshot();
      fixture.promptHistoryKey('ArrowDown');const revisited=snapshot();fixture.promptHistoryKey('ArrowDown');const restored=snapshot();
      await fixture.openMentionChat('chat-quote-history-whitespace',{messages:[{role:'user',content:${JSON.stringify(asQuote(whitespaceQuote).trim())},promptText:'',quotes:[${JSON.stringify(whitespaceQuote)}]}]});
      fixture.input('Bozza dopo citazione sola');fixture.promptHistoryKey('ArrowUp');const whitespace=snapshot();
      return {draft,recalled,legacy,revisited,restored,whitespace,calls:fixture.data.calls.length-calls};
    })()`);
    assert.equal(result.recalled.text,'Spiega questa citazione.');assert.deepEqual(result.recalled.quotes,['"'+quote+'"']);assert.equal(result.legacy.text,'Vecchio messaggio senza metadata');assert.deepEqual(result.legacy.quotes,[]);assert.deepEqual(result.revisited,result.recalled);assert.deepEqual(result.restored,result.draft);assert.equal(result.calls,0);
    assert.equal(result.whitespace.text,'');assert.deepEqual(result.whitespace.quotes,['"'+whitespaceQuote+'"']);
  });

  await test('prompt history respects ordinary multiline editing, selections, modifiers, IME and attachment suggestion keys', async () => {
    const result=await page(`(async()=>{
      await fixture.openMentionChat('chat-prompt-history-editing',{messages:[{role:'user',content:'Prompt precedente'}]});
      const calls=fixture.data.calls.length,input=document.getElementById('chat-input'),native=[];
      fixture.input('Prima riga\\nSeconda riga');input.setSelectionRange(input.value.length,input.value.length);
      native.push({handled:fixture.promptHistoryKey('ArrowUp'),text:input.value});
      for(const options of [{shiftKey:true},{ctrlKey:true},{altKey:true},{metaKey:true},{isComposing:true}]){
        fixture.input('Bozza da modificare');input.setSelectionRange(0,0);
        native.push({handled:fixture.promptHistoryKey('ArrowUp',options),text:input.value});
      }
      fixture.input('Testo selezionato');input.setSelectionRange(0,5);
      const selectedBefore=fixture.promptSnapshot(),selectedHandled=fixture.promptHistoryKey('ArrowUp'),selectedAfter=fixture.promptSnapshot();
      fixture.input('Prima riga\\nSeconda riga');input.setSelectionRange(3,3);fixture.promptHistoryKey('ArrowUp');const firstLine=input.value;
      fixture.input('Prompt modificato\\nNuova riga');input.setSelectionRange(input.value.length,input.value.length);
      const editedNative=fixture.promptHistoryKey('ArrowUp'),edited=input.value;
      input.setSelectionRange(2,2);const editedDraft=fixture.promptSnapshot();fixture.promptHistoryKey('ArrowUp');const recalled=input.value;
      fixture.promptHistoryKey('ArrowDown');const editedRestored=fixture.promptSnapshot();
      window.YAAM.chooseChatFiles=async()=>[{name:'uno.txt',path:'/offline/uno.txt'},{name:'due.txt',path:'/offline/due.txt'}];
      fixture.click('#chat-attach');await fixture.settle();fixture.input('@');await fixture.settle();
      const suggestions=!document.getElementById('chat-mention-menu').classList.contains('hidden');
      const mentionHandled=fixture.promptHistoryKey('ArrowUp'),mentionText=input.value;
      fixture.promptHistoryKey('Escape');
      await fixture.openMentionChat('chat-prompt-history-empty');fixture.input('Nessun precedente');
      const emptyHandled=fixture.promptHistoryKey('ArrowUp'),emptyText=document.getElementById('chat-input').value;
      return {native,selectedBefore,selectedHandled,selectedAfter,firstLine,editedNative,edited,editedDraft,recalled,editedRestored,suggestions,mentionHandled,mentionText,emptyHandled,emptyText,calls:fixture.data.calls.length-calls};
    })()`);
    assert.deepEqual(result.native,[{handled:false,text:'Prima riga\nSeconda riga'},...Array.from({length:5},()=>({handled:false,text:'Bozza da modificare'}))]);
    assert.equal(result.selectedHandled,false);assert.deepEqual(result.selectedAfter,result.selectedBefore);assert.equal(result.firstLine,'Prompt precedente');
    assert.equal(result.editedNative,false);assert.equal(result.edited,'Prompt modificato\nNuova riga');assert.equal(result.recalled,'Prompt precedente');assert.deepEqual(result.editedRestored,result.editedDraft);
    assert.equal(result.suggestions,true);assert.equal(result.mentionHandled,true);assert.equal(result.mentionText,'@');
    assert.equal(result.emptyHandled,false);assert.equal(result.emptyText,'Nessun precedente');assert.equal(result.calls,0);
  });

  await test('prompt history stays per chat and preserves composer settings and queued edits while excluding unsent queue entries', async () => {
    const result=await page(`(async()=>{
      const chatA='chat-prompt-history-a',chatB='chat-prompt-history-b';
      await fixture.openMentionChat(chatA,{messages:[{role:'user',content:'A precedente'},{role:'user',content:'A ultimo'}]});
      fixture.selectModel('claude-b');fixture.selectEffort(1);
      window.YAAM.chooseChatFiles=async()=>[{name:'history-notes.txt',path:'/offline/history-notes.txt'}];
      fixture.data.kb=[{kind:'file',name:'history-memory.md',path:'history-memory.md'}];
      fixture.click('#chat-attach');fixture.click('#chat-kb-add');await fixture.settle();
      const settings=()=>({provider:document.getElementById('chat-provider-label').textContent,model:document.getElementById('chat-model').value,effort:document.getElementById('chat-effort').value,
        attachments:[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent),kb:document.getElementById('chat-kb-list').textContent});
      fixture.input('Bozza A');const input=()=>document.getElementById('chat-input');input().setSelectionRange(2,2);
      const before=settings(),draftA=fixture.promptSnapshot();fixture.promptHistoryKey('ArrowUp');
      await fixture.openMentionChat(chatB,{provider:'grok',model:'grok-a',effort:'high',messages:[{role:'user',content:'B precedente'}]});
      fixture.input('Bozza B');fixture.promptHistoryKey('ArrowUp');const recalledB=input().value;
      await fixture.openQueueChat(chatA);const reopenedA=input().value;fixture.promptHistoryKey('ArrowDown');const restoredA=fixture.promptSnapshot(),after=settings();
      await fixture.openQueueChat(chatB);const reopenedB=input().value;fixture.promptHistoryKey('ArrowDown');const restoredB=input().value;
      await fixture.openQueueChat(chatA);const index=fixture.data.calls.length;
      fixture.enter('A richiesta in corso');await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.enter('A messaggio ancora in coda');fixture.queueAction('A messaggio ancora in coda','edit');await fixture.settle();
      const queueDraft=fixture.promptSnapshot(),queueSettings=settings();fixture.promptHistoryKey('ArrowUp');const latestSent=input().value;
      fixture.promptHistoryKey('ArrowUp');const earlierSent=input().value;fixture.promptHistoryKey('ArrowDown');fixture.promptHistoryKey('ArrowDown');
      const queueRestored=fixture.promptSnapshot(),queueSettingsAfter=settings(),callsBeforeSend=fixture.data.calls.length-index;
      fixture.enter('A coda modificata');const queueAfterEdit=fixture.queued();fixture.finish(index,'A risposta completata');
      await fixture.until(()=>fixture.data.calls.length===index+2);fixture.promptHistoryKey('ArrowUp');const dispatchedRecalled=input().value;
      fixture.finish(index+1,'A risposta in coda completata');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return {before,after,draftA,recalledB,reopenedA,restoredA,reopenedB,restoredB,queueDraft,latestSent,earlierSent,queueRestored,queueSettings,queueSettingsAfter,callsBeforeSend,queueAfterEdit,dispatchedRecalled,calls:fixture.data.calls.slice(index)};
    })()`);
    assert.equal(result.recalledB,'B precedente');assert.equal(result.reopenedA,'A ultimo');assert.deepEqual(result.restoredA,result.draftA);assert.deepEqual(result.after,result.before);
    assert.equal(result.reopenedB,'B precedente');assert.equal(result.restoredB,'Bozza B');assert.equal(result.latestSent,'A richiesta in corso');assert.equal(result.earlierSent,'A ultimo');
    assert.deepEqual(result.queueRestored,result.queueDraft);assert.deepEqual(result.queueSettingsAfter,result.queueSettings);assert.equal(result.callsBeforeSend,1);
    assert.deepEqual(result.queueAfterEdit,['A coda modificata']);assert.equal(result.dispatchedRecalled,'A coda modificata');assert.equal(result.calls.length,2);
    assert.ok(result.calls.every(call=>call.conversationId==='chat-prompt-history-a'&&call.provider==='claude'&&call.model==='claude-b'&&call.effort==='max'));
  });

  // Exercise workspace routing with independent pane DOM and mocked providers,
  // checking native drag eligibility before simulating the transfer events.
  // These helpers deliberately use elements within a pane;
  // the active pane's compatibility IDs must never route another pane's input.
  await page(`(() => {
    fixture.panes = () => [...document.querySelectorAll('#chat-view .chat-pane')];
    fixture.pane = title => fixture.panes().find(pane=>pane.querySelector('.chat-pane-title')?.textContent.trim()===title);
    fixture.field = (pane,name) => pane.querySelector('[data-chat-field="'+name+'"]');
    fixture.activatePane = async pane => {
      pane.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,button:0}));
      fixture.field(pane,'chat-input').focus();await fixture.settle();
    };
    fixture.paneInput = (pane,text,send=false) => {
      const input=fixture.field(pane,'chat-input');input.focus();input.value=text;
      input.dispatchEvent(new Event('input',{bubbles:true}));
      if(send)input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    };
    fixture.paneState = pane => ({
      text:fixture.field(pane,'chat-thread').textContent,
      draft:fixture.field(pane,'chat-input').value,
      queue:[...pane.querySelectorAll('.chat-queue-text')].map(node=>node.textContent),
      running:fixture.field(pane,'chat-send').classList.contains('is-stop'),
      context:fixture.field(pane,'chat-context-count').textContent,
      minimap:[...pane.querySelectorAll('.chat-minimap-text')].map(node=>node.textContent),
    });
    fixture.rect = node => {const r=node.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};
    fixture.beginSplitDrag = async (id,target,edge) => {
      const source=document.querySelector('#chat-history-list [data-chat-id="'+id+'"] .chat-history-open');
      if(!source)throw Error('Missing history drag source '+id);
      if(getComputedStyle(source).webkitUserDrag!=='element')throw Error('History source cannot start a native drag');
      const dataTransfer=new DataTransfer();
      const started=source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));
      if(!started)throw Error('History dragstart was cancelled');
      const r=target.getBoundingClientRect(),offset=30;
      const clientX=edge==='left'?r.left+offset:edge==='right'?r.right-offset:r.left+r.width/2;
      const clientY=edge==='top'?r.top+offset:edge==='bottom'?r.bottom-offset:r.top+r.height/2;
      target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer,clientX,clientY}));await fixture.settle();
      return {source,target,dataTransfer,clientX,clientY};
    };
    fixture.endSplitDrag = async (drag,drop=true) => {
      if(drop)drag.target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:drag.dataTransfer,clientX:drag.clientX,clientY:drag.clientY}));
      drag.source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:drag.dataTransfer}));await fixture.settle();
    };
    fixture.splitChat = async (id,target,edge) => {
      const drag=await fixture.beginSplitDrag(id,target,edge);await fixture.endSplitDrag(drag);
      await fixture.until(()=>fixture.pane(id) && (YAAMChat.forConversation(id)?.isRunning || !fixture.field(fixture.pane(id),'chat-model').disabled));
      return fixture.pane(id);
    };
    fixture.seedSplitChats = async chats => {
      while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}
      for(const chat of chats)fixture.data.chats[chat.id]={title:chat.id,provider:'claude',model:'claude-a',effort:'medium',messages:[],...chat};
      window.YAAMChat.show();await fixture.until(()=>chats.every(chat=>document.querySelector('#chat-history-list [data-chat-id="'+chat.id+'"] .chat-history-open')));
      await fixture.openQueueChat(chats[0].id);
    };
  })()`);

  await page(`(() => {
    fixture.readingMessages=(label,count=18)=>Array.from({length:count},(_,index)=>[{role:'user',content:label+' richiesta '+(index+1)},{role:'assistant',status:'complete',content:label+' risposta '+(index+1)+'\\n\\n'+'Dettaglio da leggere nel punto salvato della conversazione. '.repeat(55)}]).flat();
    fixture.readingMetrics=(pane,index)=>{const thread=fixture.field(pane,'chat-thread'),node=thread.querySelectorAll('.chat-msg,.chat-error')[index];return {scrollTop:thread.scrollTop,remaining:thread.scrollHeight-thread.scrollTop-thread.clientHeight,offset:node?node.getBoundingClientRect().top-thread.getBoundingClientRect().top:null,text:node?.textContent,visible:thread.checkVisibility()};};
    fixture.readingPlace=async(pane,index,offset=-9)=>{const thread=fixture.field(pane,'chat-thread'),node=thread.querySelectorAll('.chat-msg,.chat-error')[index];if(!node)throw Error('Missing reading anchor '+index);thread.scrollTop+=node.getBoundingClientRect().top-thread.getBoundingClientRect().top-offset;thread.dispatchEvent(new Event('scroll'));await fixture.settle();return fixture.readingMetrics(pane,index);};
    fixture.readingFlush=async()=>{await fixture.settle();await window.YAAMChat.flushReadingPositions();await fixture.settle();};
  })()`);

  await test('composer collapse preserves draft, selection, attachments, quotes, queue and reading anchor through reopen and persisted JSON',async()=>{
    for (const theme of ['light','dark']) {
      const result=await page(`(async()=>{
        document.documentElement.dataset.theme=${JSON.stringify(theme)};
        const id='composer-collapse-'+${JSON.stringify(theme)},otherId=id+'-other';
        const selection={provider:'claude',model:'claude-a',effort:'medium',permissionMode:'ask'};
        const state={version:1,draft:{text:'Bozza lunga da conservare. '+ 'Testo ancora da scrivere. '.repeat(50),quotes:['Citazione conservata'],attachments:[{name:'Cartella',path:'/fixture/folder',kind:'folder'}],kb:[],...selection},queue:{paused:true,pending:[{id:'pending-collapse',text:'In coda',attachments:[],kb:[],...selection}]}};
        const messages=fixture.readingMessages('COLLAPSE');
        messages[1].subagents=[{id:'collapse-child',title:'Controllare allegati',titleSource:'reported',status:'completed',taskSummary:'Controllare allegati.',resultSummary:'Allegati verificati.'}];
        await fixture.seedSplitChats([{id,messages,composerState:state},{id:otherId,messages:fixture.readingMessages('OTHER',2)}]);
        const pane=fixture.pane(id),input=fixture.field(pane,'chat-input'),thread=fixture.field(pane,'chat-thread'),box=pane.querySelector('.chat-composer-box');
        input.focus();input.setSelectionRange(4,10);const selectionBefore=[input.selectionStart,input.selectionEnd];
        const original=await fixture.readingPlace(pane,12),height=thread.clientHeight,calls=fixture.data.calls.length;
        const detailsVisible=()=>['chat-attachments','chat-subagents','chat-queue','chat-provider-button','chat-permission-button'].map(name=>fixture.field(pane,name).checkVisibility());
        const beforeDetails=detailsVisible();
        await YAAMChat.flushPendingState();const normalizedState=JSON.parse(JSON.stringify(fixture.data.chats[id].composerState));
        fixture.field(pane,'chat-composer-collapse').click();await fixture.settle();await YAAMChat.flushPendingState();
        const collapsed={hidden:!input.checkVisibility(),shown:fixture.field(pane,'chat-composer-restore').checkVisibility(),toolbar:pane.querySelector('.chat-composer-bar').checkVisibility(),details:detailsVisible(),boxHeight:box.getBoundingClientRect().height,height:thread.clientHeight,reading:fixture.readingMetrics(pane,12),state:JSON.parse(JSON.stringify(fixture.data.chats[id].composerState)),focused:document.activeElement===fixture.field(pane,'chat-composer-restore'),icon:getComputedStyle(fixture.field(pane,'chat-composer-restore').querySelector('span')).maskImage};
        await fixture.openQueueChat(otherId);await fixture.openQueueChat(id);await fixture.settle();
        const parked=box.classList.contains('is-composer-collapsed');
        fixture.field(pane,'chat-composer-restore').click();await fixture.settle();await YAAMChat.flushPendingState();
        const restored={same:input===fixture.field(pane,'chat-input'),details:detailsVisible(),value:input.value,selection:[input.selectionStart,input.selectionEnd],focused:document.activeElement===input,reading:fixture.readingMetrics(pane,12),state:JSON.parse(JSON.stringify(fixture.data.chats[id].composerState))};
        fixture.field(pane,'chat-composer-collapse').click();await fixture.settle();await YAAMChat.flushPendingState();
        const saved=JSON.parse(JSON.stringify(fixture.data.chats[id]));saved.id=id+'-reload';saved.title=saved.id;
        await fixture.openMentionChat(saved.id,saved);const fresh=fixture.pane(saved.id);await fixture.settle();
        const reloaded={collapsed:fresh.querySelector('.chat-composer-box').classList.contains('is-composer-collapsed'),value:fixture.field(fresh,'chat-input').value,reading:fixture.readingMetrics(fresh,12)};
        fixture.field(fresh,'chat-composer-restore').click();await fixture.settle();
        return {state:normalizedState,beforeDetails,original,height,selectionBefore,collapsed,parked,restored,reloaded,calls:fixture.data.calls.length-calls,overflow:pane.scrollWidth>pane.clientWidth+1};
      })()`);
      assert.equal(result.collapsed.hidden,true);assert.equal(result.collapsed.shown,true);assert.equal(result.collapsed.focused,true);
      assert.equal(result.collapsed.toolbar,false);assert.ok(result.collapsed.height>result.height+80,JSON.stringify(result));assert.match(result.collapsed.icon,/back\.png/);
      assert.deepEqual(result.beforeDetails,[true,true,true,true,true]);assert.deepEqual(result.collapsed.details,[false,false,false,false,false]);
      assert.ok(result.collapsed.boxHeight<=40,JSON.stringify(result.collapsed));assert.deepEqual(result.restored.details,result.beforeDetails);
      assert.deepEqual(result.collapsed.state,{...result.state,collapsed:true});assert.equal(result.parked,true);
      assert.equal(result.restored.same,true);assert.equal(result.restored.value,result.state.draft.text);assert.equal(result.restored.focused,true);
      assert.deepEqual(result.restored.selection,result.selectionBefore);assert.deepEqual(result.restored.state,result.state);
      assert.equal(result.reloaded.collapsed,true);assert.equal(result.reloaded.value,result.state.draft.text);
      for(const metric of [result.collapsed.reading,result.restored.reading,result.reloaded.reading]) assert.ok(Math.abs(metric.offset-result.original.offset)<3,JSON.stringify({metric,original:result.original}));
      assert.equal(result.calls,0);assert.equal(result.overflow,false);
    }
  });

  await test('composer collapse keeps Stop available during a response and reopens with the keyboard without sending its draft',async()=>{
    const before=await page(`(async()=>{
      const id='composer-collapse-running';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('ACTIVE',3)}]);
      const pane=fixture.pane(id),start=fixture.data.calls.length;
      fixture.paneInput(pane,'Richiesta in corso',true);await fixture.until(()=>fixture.data.calls.length===start+1);
      fixture.paneInput(pane,'Bozza intatta durante la risposta');
      fixture.field(pane,'chat-composer-collapse').click();await fixture.settle();
      const stop=fixture.field(pane,'chat-send'),available=stop.checkVisibility()&&stop.classList.contains('is-stop');
      const hiddenControls=['chat-provider-button','chat-permission-button','chat-attach','chat-enqueue','chat-schedule-button','chat-subagent-archive'].every(name=>!fixture.field(pane,name).checkVisibility());
      fixture.emit(start,'Risposta in arrivo');fixture.finish(start,'Risposta completata');
      await fixture.until(()=>!stop.classList.contains('is-stop'));
      fixture.collapseKeyboard={pane,start};fixture.field(pane,'chat-composer-restore').focus();
      return {available,hiddenControls,idleBarHidden:!pane.querySelector('.chat-composer-bar').checkVisibility(),collapsed:pane.querySelector('.chat-composer-box').classList.contains('is-composer-collapsed')};
    })()`);
    assert.equal(before.available,true);assert.equal(before.hiddenControls,true);assert.equal(before.idleBarHidden,true);assert.equal(before.collapsed,true);
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});
    win.webContents.sendInputEvent({type:'char',keyCode:'\r'});
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Return'});
    const after=await page(`(async()=>{await fixture.settle();const {pane,start}=fixture.collapseKeyboard;return {collapsed:pane.querySelector('.chat-composer-box').classList.contains('is-composer-collapsed'),focused:document.activeElement===fixture.field(pane,'chat-input'),draft:fixture.field(pane,'chat-input').value,calls:fixture.data.calls.length-start}})()`);
    assert.equal(after.collapsed,false);assert.equal(after.focused,true);assert.equal(after.draft,'Bozza intatta durante la risposta');assert.equal(after.calls,1);
  });

  await test('composer collapse leaves one short row in a 320-pixel split pane',async()=>{
    win.setContentSize(1000,600);
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'collapse-narrow-a'},{id:'collapse-narrow-b'},{id:'collapse-narrow-c'}]);
      const a=fixture.pane('collapse-narrow-a'),b=await fixture.splitChat('collapse-narrow-b',a,'right');
      b.scrollIntoView({block:'center',inline:'center'});await fixture.settle();
      const pane=await fixture.splitChat('collapse-narrow-c',b,'bottom');await fixture.activatePane(pane);
      fixture.paneInput(pane,'Bozza da conservare. '.repeat(80));
      fixture.field(pane,'chat-composer-collapse').click();await fixture.settle();
      const row=pane.querySelector('.chat-composer-box'),restore=fixture.field(pane,'chat-composer-restore');
      return {pane:fixture.rect(pane),row:fixture.rect(row),restore:fixture.rect(restore),overflow:row.scrollWidth>row.clientWidth+1,buttons:[...row.querySelectorAll('button')].filter(node=>node.checkVisibility()).length};
    })()`);
    assert.ok(result.pane.width>=319&&result.pane.width<400,JSON.stringify(result));
    assert.ok(result.row.height<=40,JSON.stringify(result));assert.equal(result.buttons,1);assert.equal(result.overflow,false);
    assert.ok(result.restore.left>=result.row.left&&result.restore.right<=result.row.right,JSON.stringify(result));
    win.setContentSize(1440,1000);
  });

  await test('YAAM compaction button pulses in place without rotation',async()=>{
    const result=await page(`(async()=>{
      const id='compaction-button-feedback';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('FEEDBACK',2)}]);
      const pane=fixture.pane(id),button=fixture.field(pane,'chat-YAAM-compact'),icon=button.querySelector('.chat-YAAM-compact-icon');
      const ringAnimation=getComputedStyle(pane.querySelector('.chat-context-ring')).animationName;
      button.classList.add('is-compacting');
      const animation=icon.getAnimations()[0];animation.pause();animation.currentTime=0;
      const first={opacity:getComputedStyle(icon).opacity,transform:getComputedStyle(icon).transform};
      animation.currentTime=900;
      const middle={opacity:getComputedStyle(icon).opacity,transform:getComputedStyle(icon).transform};
      button.classList.remove('is-compacting');
      return {first,middle,ringAnimation,after:getComputedStyle(icon).animationName};
    })()`);
    assert.equal(result.first.transform,'none');assert.equal(result.middle.transform,'none');
    assert.equal(result.ringAnimation,'none');
    assert.equal(Number(result.first.opacity),1);assert.equal(Number(result.middle.opacity),0.45);assert.equal(result.after,'none');
  });

  await test('scroll regression: virtualizing tall messages preserves measured space and the visible reading point',async()=>{
    const result=await page(`(async()=>{
      const id='scroll-virtual-tall';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('SCROLL',24)}]);
      const pane=fixture.pane(id),thread=fixture.field(pane,'chat-thread');
      window.YAAMChat.active().hydrateAll();
      const first=thread.querySelectorAll('.chat-msg')[1];
      first.querySelector('.chat-message-fold > summary').click();
      const height=first.getBoundingClientRect().height;
      const visible=await fixture.readingPlace(pane,40,-12),beforeHeight=thread.scrollHeight;
      await new Promise(resolve=>setTimeout(resolve,500));await fixture.settle();
      return {height,placeholder:first.getBoundingClientRect().height,deferred:first.classList.contains('is-deferred'),beforeHeight,afterHeight:thread.scrollHeight,visible,after:fixture.readingMetrics(pane,40)};
    })()`);
    assert.equal(result.deferred,true);
    assert.ok(result.height>500,JSON.stringify(result));
    assert.ok(Math.abs(result.placeholder-result.height)<2,JSON.stringify(result));
    assert.ok(Math.abs(result.afterHeight-result.beforeHeight)<2,JSON.stringify(result));
    assert.ok(Math.abs(result.after.offset-result.visible.offset)<2,JSON.stringify(result));
  });

  await test('scroll regression: a message partly above the viewport hydrates without skipping its newly rendered text',async()=>{
    const result=await page(`(async()=>{
      const id='scroll-partly-visible';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('HYDRATE',40)}]);
      const pane=fixture.pane(id),thread=fixture.field(pane,'chat-thread'),node=thread.querySelectorAll('.chat-msg')[1];
      const deferred=node.classList.contains('is-deferred');
      thread.dispatchEvent(new WheelEvent('wheel',{deltaY:-200,bubbles:true}));
      thread.scrollTop+=node.getBoundingClientRect().top-thread.getBoundingClientRect().top+70;
      thread.dispatchEvent(new Event('scroll'));
      const before=node.getBoundingClientRect().top-thread.getBoundingClientRect().top;
      await fixture.settle();await new Promise(resolve=>setTimeout(resolve,400));await fixture.settle();
      return {deferred,before,after:node.getBoundingClientRect().top-thread.getBoundingClientRect().top,hydrated:!node.classList.contains('is-deferred')};
    })()`);
    assert.equal(result.deferred,true);assert.equal(result.hydrated,true);
    assert.ok(Math.abs(result.after-result.before)<3,JSON.stringify(result));
  });

  await test('scroll regression: delayed restoration cannot erase progress inside a temporarily shorter streamed message',async()=>{
    const result=await page(`(async()=>{
      const root=document.createElement('section');root.style.cssText='position:fixed;inset:0;z-index:99999;background:white';
      const thread=document.createElement('div');thread.style.cssText='height:400px;overflow:auto;overflow-anchor:none';root.append(thread);document.body.append(root);
      const messages=Array.from({length:4},(_,i)=>({role:'assistant',content:'Message '+i})),chat={id:'scroll-controller',messages};
      for(const message of messages){const node=document.createElement('div');node.style.height='1800px';node.textContent=message.content;thread.append(node)}
      const nodes=[...thread.children],reader=YAAMChatReadingPosition.create({root,thread,getChat:()=>chat,getBinding:node=>({owner:chat,message:messages[nodes.indexOf(node)]}),canSave:()=>false});
      try {
        reader.show();thread.scrollTop=2800;reader.navigate();const original=reader.capture();
        reader.beforeRender();nodes[1].style.height='100px';reader.afterRender();
        await fixture.settle();
        // Another stream frame arrives while the media in the bubble is still loading.
        reader.beforeRender();nodes[3].textContent+=' more tokens';reader.afterRender();
        nodes[1].style.height='1800px';await fixture.settle();await fixture.settle();
        return {before:original.scrollTop,after:thread.scrollTop,anchor:reader.capture()?.anchor};
      } finally {await reader.destroy();root.remove()}
    })()`);
    assert.ok(Math.abs(result.after-result.before)<2,JSON.stringify(result));
  });

  await test('scroll regression: native mouse wheel keeps control during streaming and stays put when updates finish',async()=>{
    const point=await page(`(async()=>{
      const id='scroll-native-wheel';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('WHEEL',4)}]);
      const pane=fixture.pane(id),index=fixture.data.calls.length;
      fixture.paneInput(pane,'Risposta lunga da scorrere',true);await fixture.until(()=>fixture.data.calls.length===index+1);
      const source=Array.from({length:120},(_,i)=>'Paragrafo '+i+'. '+ 'Testo da leggere durante gli aggiornamenti. '.repeat(5)).join('\\n\\n');
      fixture.emit(index,source);
      await fixture.until(()=>pane.querySelectorAll('.chat-msg')[9]?.querySelector('.chat-message-fold'));
      pane.querySelectorAll('.chat-msg')[9].querySelector('.chat-message-fold > summary').click();
      await fixture.readingPlace(pane,9,-1500);
      const thread=fixture.field(pane,'chat-thread'),node=thread.querySelectorAll('.chat-msg')[9],rect=thread.getBoundingClientRect();
      fixture.wheelScroll={pane,thread,node,index,source,trusted:0};
      thread.addEventListener('wheel',event=>{if(event.isTrusted)fixture.wheelScroll.trusted++},{passive:true});
      return {x:Math.round(rect.left+rect.width/2),y:Math.round(rect.top+rect.height/2)};
    })()`);
    try {
      const bounds=await page(`(()=>{
        const {thread,pane}=fixture.wheelScroll;
        const view=document.getElementById('chat-view');
        view.scrollTop=view.scrollHeight;
        return {
          workspaceScroll:view.scrollTop,
          composerGap:Math.round(view.getBoundingClientRect().bottom-pane.querySelector('.chat-composer').getBoundingClientRect().bottom),
          transcriptScrolls:thread.scrollHeight>thread.clientHeight,
        };
      })()`);
      assert.deepEqual(bounds,{workspaceScroll:0,composerGap:0,transcriptScrolls:true});
      for(const direction of [-1,1]){
        let previous=await page('fixture.wheelScroll.node.getBoundingClientRect().top');
        for(let step=0;step<5;step++){
          win.webContents.sendInputEvent({type:'mouseWheel',...point,deltaX:0,deltaY:direction*120,canScroll:true});
          const next=await page(`(async()=>{
            const f=fixture.wheelScroll,extra='\\n\\nNuovo testo arrivato durante lo scorrimento.';f.source+=extra;fixture.emit(f.index,extra);
            await new Promise(resolve=>setTimeout(resolve,160));await fixture.settle();return f.node.getBoundingClientRect().top;
          })()`);
          assert.ok((next-previous)*direction>60,JSON.stringify({direction,step,previous,next}));previous=next;
        }
      }
      const result=await page(`(async()=>{
        const f=fixture.wheelScroll,before=f.node.getBoundingClientRect().top;
        await new Promise(resolve=>setTimeout(resolve,450));const idle=f.node.getBoundingClientRect().top;
        fixture.finish(f.index,f.source);await fixture.until(()=>!fixture.field(f.pane,'chat-send').classList.contains('is-stop'));await fixture.settle();
        return {before,idle,after:f.thread.querySelectorAll('.chat-msg')[9].getBoundingClientRect().top,trusted:f.trusted};
      })()`);
      assert.equal(result.trusted,10);assert.ok(Math.abs(result.idle-result.before)<2,JSON.stringify(result));assert.ok(Math.abs(result.after-result.before)<2,JSON.stringify(result));
    } finally {
      await page(`(async()=>{const f=fixture.wheelScroll;fixture.finish(f.index,f.source);await fixture.settle();delete fixture.wheelScroll})()`);
    }
  });

  await test('chat reading positions survive history switches, split reopening and a new controller loaded from persisted JSON without changing chat contents or order',async()=>{
    win.setContentSize(1600,1000);
    try {
      const result=await page(`(async()=>{
        const id='reading-position-history',otherId='reading-position-other',messages=fixture.readingMessages('A');
        await fixture.seedSplitChats([{id,messages,createdAt:'2026-09-01T10:00:00Z',updatedAt:'2026-09-02T10:00:00Z'},{id:otherId,messages:fixture.readingMessages('B')}]);
        const pane=fixture.pane(id),index=12,withoutPosition=chat=>{const copy=JSON.parse(JSON.stringify(chat));delete copy.readingPosition;return copy;};
        const contentBefore=withoutPosition(fixture.data.chats[id]),savedBefore=fixture.data.saved.length,orderBefore=[...document.querySelectorAll('#chat-history-list .chat-history-item')].map(node=>node.dataset.chatId);
        const original=await fixture.readingPlace(pane,index);await fixture.readingFlush();const persisted=JSON.parse(JSON.stringify(fixture.data.chats[id].readingPosition));
        const metadataOnly={content:withoutPosition(fixture.data.chats[id]),fullSaves:fixture.data.saved.length-savedBefore,order:[...document.querySelectorAll('#chat-history-list .chat-history-item')].map(node=>node.dataset.chatId)};
        await fixture.openQueueChat(otherId);await fixture.openQueueChat(id);await fixture.until(()=>Math.abs(fixture.readingMetrics(pane,index).offset-original.offset)<3);const history=fixture.readingMetrics(pane,index);
        const other=await fixture.splitChat(otherId,pane,'right');await fixture.readingPlace(pane,index);await fixture.readingPlace(other,8,-7);await fixture.readingFlush();
        const split=fixture.readingMetrics(pane,index),otherBefore=fixture.readingMetrics(other,8);pane.querySelector('.chat-pane-close').click();await fixture.settle();
        const reopened=await fixture.splitChat(id,other,'right');await fixture.until(()=>Math.abs(fixture.readingMetrics(reopened,index).offset-split.offset)<3);const afterSplit=fixture.readingMetrics(reopened,index),otherAfter=fixture.readingMetrics(other,8);
        await fixture.readingFlush();const stored=JSON.parse(JSON.stringify(fixture.data.chats[id]));const freshId='reading-position-from-json';stored.id=freshId;stored.title=freshId;
        while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}
        await fixture.openMentionChat(freshId,stored);const fresh=fixture.pane(freshId);await fixture.until(()=>Math.abs(fixture.readingMetrics(fresh,index).offset-split.offset)<3);
        return {original,persisted,contentBefore,orderBefore,metadataOnly,history,split,afterSplit,otherBefore,otherAfter,recreated:fixture.readingMetrics(fresh,index),newController:fresh!==pane,storedPosition:fixture.data.chats[freshId].readingPosition,calls:fixture.data.readingPositionCalls.filter(call=>call.id===id)};
      })()`);
      assert.ok(result.original.scrollTop>500);assert.ok(result.original.remaining>500);assert.equal(result.persisted.version,1);assert.equal(result.persisted.atBottom,false);assert.ok(result.persisted.scrollTop>500);assert.ok(Number.isInteger(result.persisted.anchor.index));assert.equal(typeof result.persisted.anchor.key,'string');assert.ok(result.persisted.anchor.key.length>0);
      assert.deepEqual(result.metadataOnly.content,result.contentBefore);assert.deepEqual(result.metadataOnly.order,result.orderBefore);assert.equal(result.metadataOnly.fullSaves,0);assert.ok(result.calls.length>0);
      for(const state of [result.history,result.afterSplit,result.recreated]){assert.ok(state.scrollTop>500);assert.ok(state.remaining>500);assert.equal(state.text,result.original.text);assert.ok(Math.abs(state.offset-result.original.offset)<3);}
      assert.ok(Math.abs(result.otherAfter.offset-result.otherBefore.offset)<3);assert.equal(result.newController,true);assert.equal(result.storedPosition.atBottom,false);
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-reading-position.png'),(await win.webContents.capturePage()).toPNG());
    } finally {
      await page(`(async()=>{while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}})()`);win.setContentSize(1100,720);
    }
  });

  await test('live and parked responses preserve a historical reading anchor while readers at the bottom keep following output',async()=>{
    const result=await page(`(async()=>{
      const id='reading-position-stream',otherId='reading-position-stream-other';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('STREAM')},{id:otherId,messages:fixture.readingMessages('OTHER',4)}]);
      const pane=fixture.pane(id),index=10,start=fixture.data.calls.length;fixture.paneInput(pane,'Richiesta con lettura storica',true);await fixture.until(()=>fixture.data.calls.length===start+1);
      const historical=await fixture.readingPlace(pane,index);await fixture.readingFlush();fixture.emit(start,'Prima risposta live. '+ 'Nuovo contenuto sotto il punto letto. '.repeat(80));await fixture.settle();const live=fixture.readingMetrics(pane,index);
      fixture.finish(start,'Risposta live completata. '+ 'Testo definitivo. '.repeat(90));await fixture.until(()=>!fixture.field(pane,'chat-send').classList.contains('is-stop'));const completed=fixture.readingMetrics(pane,index);
      fixture.paneInput(pane,'Richiesta da completare mentre la chat è nascosta',true);await fixture.until(()=>fixture.data.calls.length===start+2);const parkedAnchor=await fixture.readingPlace(pane,14);await fixture.readingFlush();const beforeHide=JSON.parse(JSON.stringify(fixture.data.chats[id].readingPosition));
      await fixture.openQueueChat(otherId);fixture.emit(start+1,'Risposta arrivata nella chat parcheggiata. '+ 'Nuovo dettaglio. '.repeat(90));fixture.finish(start+1,'Risposta conclusa nella chat parcheggiata. '+ 'Risultato finale. '.repeat(100));await fixture.until(()=>!fixture.data.chats[id].messages.some(message=>message.status==='running'));await fixture.readingFlush();const afterHidden=JSON.parse(JSON.stringify(fixture.data.chats[id].readingPosition));
      await fixture.openQueueChat(id);await fixture.until(()=>Math.abs(fixture.readingMetrics(pane,14).offset-parkedAnchor.offset)<3);const restored=fixture.readingMetrics(pane,14);
      const thread=fixture.field(pane,'chat-thread');thread.scrollTop=thread.scrollHeight;thread.dispatchEvent(new Event('scroll'));await fixture.readingFlush();fixture.paneInput(pane,'Richiesta da seguire in fondo',true);await fixture.until(()=>fixture.data.calls.length===start+3);fixture.emit(start+2,'Risposta da seguire. '+ 'Contenuto lungo in fondo. '.repeat(160));await fixture.settle();const followed=fixture.readingMetrics(pane,14);
      fixture.finish(start+2,'Risposta completa in fondo. '+ 'Contenuto definitivo. '.repeat(180));await fixture.until(()=>!fixture.field(pane,'chat-send').classList.contains('is-stop'));await fixture.readingFlush();
      return {historical,live,completed,parkedAnchor,beforeHide,afterHidden,restored,followed,final:fixture.readingMetrics(pane,14),bottomPosition:fixture.data.chats[id].readingPosition};
    })()`);
    for(const state of [result.live,result.completed]){assert.ok(Math.abs(state.offset-result.historical.offset)<3);assert.ok(state.remaining>500);}
    assert.deepEqual(result.afterHidden,result.beforeHide);assert.ok(Math.abs(result.restored.offset-result.parkedAnchor.offset)<3);assert.ok(result.restored.remaining>500);
    assert.ok(result.followed.remaining<3);assert.ok(result.final.remaining<3);assert.equal(result.bottomPosition.atBottom,true);
  });

  await test('a restored reading anchor remains stable when delayed preview content above it changes height',async()=>{
    const result=await page(`(async()=>{
      const id='reading-position-media';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('MEDIA')}]);const pane=fixture.pane(id),index=16;
      const original=await fixture.readingPlace(pane,index);await fixture.readingFlush();const stored=JSON.parse(JSON.stringify(fixture.data.chats[id]));stored.id='reading-position-media-reloaded';stored.title=stored.id;
      await fixture.openMentionChat(stored.id,stored);const reloaded=fixture.pane(stored.id),thread=fixture.field(reloaded,'chat-thread');await fixture.until(()=>Math.abs(fixture.readingMetrics(reloaded,index).offset-original.offset)<3);
      const before=fixture.readingMetrics(reloaded,index),image=document.createElement('img');image.alt='Anteprima caricata dopo il ripristino';image.src=${JSON.stringify(pixelImage)};image.style.cssText='display:block;width:260px;height:360px';thread.querySelector('.chat-msg--assistant .chat-bubble').append(image);await image.decode();await fixture.settle();await fixture.settle();
      const afterLoad=fixture.readingMetrics(reloaded,index);image.style.height='540px';await fixture.settle();await fixture.settle();const afterResize=fixture.readingMetrics(reloaded,index);await fixture.readingFlush();
      return {original,before,afterLoad,afterResize,position:fixture.data.chats[stored.id].readingPosition,decoded:image.naturalWidth>0};
    })()`);
    assert.equal(result.decoded,true);for(const state of [result.before,result.afterLoad,result.afterResize]){assert.ok(Math.abs(state.offset-result.original.offset)<3);assert.ok(state.remaining>500);assert.equal(state.text,result.original.text);}
    assert.ok(result.afterLoad.scrollTop>result.before.scrollTop+300);assert.ok(result.afterResize.scrollTop>result.afterLoad.scrollTop+150);assert.equal(result.position.atBottom,false);
  });

  await test('deleting a message above the reading point and rolling back a failed deletion preserve the visible message and offset',async()=>{
    const result=await page(`(async()=>{
      const id='reading-position-delete';await fixture.seedSplitChats([{id,messages:fixture.readingMessages('DELETE')}]);const pane=fixture.pane(id),thread=fixture.field(pane,'chat-thread'),content='DELETE richiesta 9';
      await fixture.readingPlace(pane,16);await fixture.readingFlush();
      const anchor=()=>[...thread.querySelectorAll('.chat-msg--user')].find(node=>node.querySelector('.chat-bubble-text')?.textContent===content);
      const metrics=()=>({text:anchor()?.textContent,offset:anchor()?.getBoundingClientRect().top-thread.getBoundingClientRect().top,scrollTop:thread.scrollTop});
      const before=metrics(),count=fixture.data.chats[id].messages.length;await window.YAAMChat.deleteMessage(thread.querySelector('.chat-msg'));await fixture.until(()=>fixture.data.chats[id].messages.length===count-1&&Math.abs(metrics().offset-before.offset)<3);await fixture.readingFlush();const afterDelete=metrics(),savedAfterDelete=JSON.parse(JSON.stringify(fixture.data.chats[id].messages));
      fixture.data.failNextSave=1;const failed=await window.YAAMChat.deleteMessage(thread.querySelector('.chat-msg'));await fixture.until(()=>Math.abs(metrics().offset-before.offset)<3);await fixture.readingFlush();
      return {before,afterDelete,rollback:metrics(),savedAfterDelete,savedAfterRollback:fixture.data.chats[id].messages,position:fixture.data.chats[id].readingPosition,failed};
    })()`);
    assert.ok(result.before.scrollTop>500);assert.ok(result.afterDelete.scrollTop<result.before.scrollTop);for(const state of [result.afterDelete,result.rollback]){assert.equal(state.text,result.before.text);assert.ok(Math.abs(state.offset-result.before.offset)<3);}
    assert.deepEqual(result.savedAfterRollback,result.savedAfterDelete);assert.equal(result.position.atBottom,false);assert.deepEqual(result.failed,{ok:false,errorKey:'Could not delete the message.'});
  });

  await test('restoring a reading point inside a long disclosure keeps its message visible when the disclosure reopens collapsed',async()=>{
    const result=await page(`(async()=>{
      const id='reading-position-fold',otherId='reading-position-fold-other',messages=fixture.readingMessages('FOLD');
      messages[7].content='<details><summary>Approfondimento lungo</summary>\\n\\n'+ 'Contenuto esteso dentro la sezione espandibile. '.repeat(500)+'\\n\\n</details>\\n\\nRisultato breve dopo la sezione.';
      await fixture.seedSplitChats([{id,messages},{id:otherId,messages:[{role:'user',content:'Altra chat durante la lettura'}]}]);const pane=fixture.pane(id),thread=fixture.field(pane,'chat-thread');
      const target=()=>thread.querySelectorAll('.chat-msg')[7];
      thread.scrollTop+=target().getBoundingClientRect().top-thread.getBoundingClientRect().top;thread.dispatchEvent(new Event('scroll'));
      await fixture.until(()=>target().querySelector('details'));
      target().querySelector('details').open=true;await fixture.settle();const expandedHeight=target().getBoundingClientRect().height;
      const inside=await fixture.readingPlace(pane,7,-900);await fixture.readingFlush();const saved=JSON.parse(JSON.stringify(fixture.data.chats[id].readingPosition));
      await fixture.openQueueChat(otherId);await fixture.openQueueChat(id);await fixture.settle();
      const rect=target().getBoundingClientRect(),viewport=thread.getBoundingClientRect();return {expandedHeight,inside,saved,closed:!target().querySelector('details').open,collapsedHeight:rect.height,visible:rect.bottom>viewport.top+1&&rect.top<viewport.bottom,offset:rect.top-viewport.top,restoredPosition:fixture.data.chats[id].readingPosition};
    })()`);
    assert.ok(result.expandedHeight>1200);assert.ok(result.inside.offset<-800);assert.equal(result.saved.anchor.index,7);assert.equal(result.saved.atBottom,false);assert.equal(result.closed,true);assert.ok(result.collapsedHeight<result.expandedHeight/4);assert.equal(result.visible,true,JSON.stringify({offset:result.offset,height:result.collapsedHeight}));assert.equal(result.restoredPosition.anchor.key,result.saved.anchor.key);
  });

  await test('the Your messages minimap collapses to one icon, supports keyboard reopening and preserves independent pane state',async()=>{
    win.setContentSize(1900,900);
    try {
      const before=await page(`(async()=>{
        document.documentElement.style.setProperty('--project-sidebar-width','200px');document.documentElement.style.setProperty('--chat-history-width','235px');
        const messages=Array.from({length:8},(_,i)=>[{role:'user',content:'Richiesta minimappa '+(i+1)},{role:'assistant',status:'complete',content:'Risposta '+(i+1)+' '+ 'Dettaglio della conversazione. '.repeat(100)}]).flat();
        await fixture.seedSplitChats([{id:'minimap-toggle-a',messages},{id:'minimap-toggle-b',messages:[{role:'user',content:'Richiesta indipendente B'}]}]);
        await new Promise(resolve=>setTimeout(resolve,250));await fixture.settle();
        const pane=fixture.pane('minimap-toggle-a');fixture.minimapTogglePane=pane;
        fixture.minimapToggleState=owner=>{const nav=fixture.field(owner,'chat-minimap'),list=fixture.field(owner,'chat-minimap-list'),toggle=fixture.field(owner,'chat-minimap-toggle');return {collapsed:nav.classList.contains('is-collapsed'),expanded:toggle.getAttribute('aria-expanded'),listHidden:list.hidden,listVisible:list.checkVisibility(),navWidth:nav.getBoundingClientRect().width,threadWidth:fixture.field(owner,'chat-thread').getBoundingClientRect().width,targets:[...list.querySelectorAll('.chat-minimap-item')].map(node=>node.getAttribute('aria-controls')),buttons:[...nav.querySelectorAll('button')].filter(node=>node.checkVisibility()).length,controls:toggle.getAttribute('aria-controls'),listId:list.id};};
        return fixture.minimapToggleState(pane);
      })()`);
      assert.equal(before.collapsed,false);assert.equal(before.expanded,'true');assert.equal(before.listVisible,true);assert.equal(before.targets.length,8);assert.equal(before.controls,before.listId);
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-minimap-toggle-expanded.png'),(await win.webContents.capturePage()).toPNG());
      const collapsed=await page(`(async()=>{
        const pane=fixture.minimapTogglePane,toggle=fixture.field(pane,'chat-minimap-toggle');toggle.focus();toggle.click();await fixture.settle();
        fixture.field(pane,'chat-minimap-list').querySelector('.chat-minimap-item').focus();
        return {...fixture.minimapToggleState(pane),hiddenCannotFocus:document.activeElement===toggle};
      })()`);
      assert.equal(collapsed.collapsed,true);assert.equal(collapsed.expanded,'false');assert.equal(collapsed.listHidden,true);assert.equal(collapsed.listVisible,false);assert.equal(collapsed.buttons,1);assert.equal(collapsed.hiddenCannotFocus,true);assert.ok(collapsed.navWidth>=36&&collapsed.navWidth<=44);assert.ok(collapsed.threadWidth>before.threadWidth+80);assert.deepEqual(collapsed.targets,before.targets);
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-minimap-toggle-collapsed.png'),(await win.webContents.capturePage()).toPNG());
      win.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});win.webContents.sendInputEvent({type:'char',keyCode:'\r'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Return'});
      const reopened=await page(`(async()=>{await fixture.until(()=>fixture.field(fixture.minimapTogglePane,'chat-minimap-toggle').getAttribute('aria-expanded')==='true');return fixture.minimapToggleState(fixture.minimapTogglePane)})()`);
      assert.equal(reopened.listHidden,false);assert.equal(reopened.listVisible,true);assert.deepEqual(reopened.targets,before.targets);assert.ok(Math.abs(reopened.threadWidth-before.threadWidth)<2,JSON.stringify({before:before.threadWidth,reopened:reopened.threadWidth}));
      const result=await page(`(async()=>{
        const pane=fixture.minimapTogglePane,thread=fixture.field(pane,'chat-thread'),list=fixture.field(pane,'chat-minimap-list'),toggle=fixture.field(pane,'chat-minimap-toggle'),item=list.querySelectorAll('.chat-minimap-item')[2],target=document.getElementById(item.getAttribute('aria-controls'));
        item.click();await fixture.until(()=>item.getAttribute('aria-current')==='location'&&target.getBoundingClientRect().top-thread.getBoundingClientRect().top<=40);const jumped=target.querySelector('.chat-bubble-text').textContent;
        toggle.click();const index=fixture.data.calls.length;fixture.paneInput(pane,'Messaggio inviato con minimappa compatta',true);await fixture.until(()=>fixture.data.calls.length===index+1);fixture.emit(index,'Risposta in streaming');await fixture.settle();const streaming=fixture.minimapToggleState(pane);
        fixture.finish(index,'Risposta terminata');await fixture.until(()=>!fixture.field(pane,'chat-send').classList.contains('is-stop'));
        await fixture.openMentionChat('minimap-toggle-other',{messages:[{role:'user',content:'Messaggio cronologia temporaneo'}]});const switched=fixture.minimapToggleState(fixture.pane('minimap-toggle-other'));
        await fixture.openQueueChat('minimap-toggle-a');const restored=fixture.minimapToggleState(pane);
        const second=await fixture.splitChat('minimap-toggle-b',pane,'right'),secondBefore=fixture.minimapToggleState(second);
        fixture.field(second,'chat-minimap-toggle').click();await fixture.settle();toggle.click();await fixture.settle();
        return {jumped,streaming,switched,restored,secondBefore,after:{first:fixture.minimapToggleState(pane),second:fixture.minimapToggleState(second)}};
      })()`);
      assert.equal(result.jumped,'Richiesta minimappa 3');for(const state of [result.streaming,result.restored]){assert.equal(state.collapsed,true);assert.equal(state.listHidden,true);assert.equal(state.expanded,'false');}
      assert.equal(result.switched.collapsed,false);assert.equal(result.switched.listHidden,false);assert.equal(result.switched.expanded,'true');
      assert.equal(result.streaming.targets.length,9);assert.equal(result.restored.targets.length,9);assert.equal(result.secondBefore.collapsed,false);assert.equal(result.secondBefore.listHidden,false);assert.equal(result.after.first.collapsed,false);assert.equal(result.after.second.collapsed,true);assert.equal(result.after.second.listHidden,true);
    } finally {
      await page(`(async()=>{while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}for(const pane of fixture.panes())if(fixture.field(pane,'chat-minimap-toggle')?.getAttribute('aria-expanded')==='false')fixture.field(pane,'chat-minimap-toggle').click();})()`);
      win.setContentSize(1100,720);
    }
  });

  await test('one compact settings menu selects provider, model and effort without changing another pane or draft',async()=>{
    win.setContentSize(1600,1000);
    const result=await page(`(async()=>{
      document.documentElement.style.setProperty('--project-sidebar-width','200px');document.documentElement.style.setProperty('--chat-history-width','235px');
      await fixture.seedSplitChats([{id:'compact-settings-a'},{id:'compact-settings-b',provider:'grok',model:'grok-a',effort:'low'}]);
      const a=fixture.pane('compact-settings-a'),b=await fixture.splitChat('compact-settings-b',a,'right');
      fixture.paneInput(b,'Bozza indipendente B');await fixture.activatePane(a);fixture.paneInput(a,'Bozza conservata A');
      const field=name=>fixture.field(a,name),button=field('chat-provider-button'),menu=field('chat-provider-menu');
      const other=()=>({provider:fixture.field(b,'chat-provider-label').textContent,model:fixture.field(b,'chat-model').value,effort:fixture.field(b,'chat-effort').value,draft:fixture.field(b,'chat-input').value});
      const before={other:other(),draft:field('chat-input').value,modelVisible:field('chat-model').checkVisibility(),effortVisible:field('chat-effort').checkVisibility(),button:fixture.rect(button)};
      const selections=[];const index=fixture.data.calls.length;
      for(const [provider,model,effortIndex] of [['openai','gpt-b',1],['claude','claude-b',1],['grok','grok-a',0]]){
        if(button.getAttribute('aria-expanded')!=='true')button.click();await fixture.settle();
        const label={openai:'OpenAI',claude:'Claude',grok:'Grok'}[provider];
        [...field('chat-provider-list').querySelectorAll('button')].find(option=>option.textContent===label).click();
        await fixture.until(()=>!field('chat-model').disabled&&[...field('chat-model').options].some(option=>option.value===model));
        field('chat-model').value=model;field('chat-model').dispatchEvent(new Event('change',{bubbles:true}));
        field('chat-effort').value=String(effortIndex);field('chat-effort').dispatchEvent(new Event('input',{bubbles:true}));await fixture.settle();
        selections.push({provider,open:menu.matches(':popover-open')&&button.getAttribute('aria-expanded')==='true',modelVisible:field('chat-model').checkVisibility(),effortVisible:field('chat-effort').checkVisibility(),contained:menu.contains(field('chat-model'))&&menu.contains(field('chat-effort')),label:button.getAttribute('aria-label'),draft:field('chat-input').value});
        menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await fixture.settle();
        selections.at(-1).escaped=!menu.matches(':popover-open')&&document.activeElement===button;
        fixture.paneInput(a,'Richiesta '+provider,true);await fixture.until(()=>fixture.data.calls.length===index+selections.length);
        fixture.finish(index+selections.length-1,'Risposta '+provider);await fixture.until(()=>!field('chat-send').classList.contains('is-stop'));
        fixture.paneInput(a,'Bozza conservata A');
      }
      button.click();await fixture.settle();field('chat-input').focus();
      // Hidden BrowserWindows update activeElement but emit no native focus events.
      field('chat-input').dispatchEvent(new FocusEvent('focusin',{bubbles:true}));await fixture.settle();
      const outsideClosed=!menu.matches(':popover-open')&&button.getAttribute('aria-expanded')==='false';
      button.click();await fixture.settle();field('chat-permission-button').dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,button:0}));await fixture.settle();const pointerClosed=!menu.matches(':popover-open');
      button.click();await fixture.settle();field('chat-provider-close').click();await fixture.settle();const closeButtonClosed=!menu.matches(':popover-open')&&document.activeElement===button;
      return {before,selections,outsideClosed,pointerClosed,closeButtonClosed,other:other(),calls:fixture.data.calls.slice(index).map(call=>({conversation:call.conversationId,provider:call.provider,model:call.model,effort:call.effort})),saved:fixture.data.chats['compact-settings-a']};
    })()`);
    assert.equal(result.before.modelVisible,false);assert.equal(result.before.effortVisible,false);assert.ok(result.before.button.width<=44);
    assert.deepEqual(result.other,result.before.other);assert.equal(result.before.draft,'Bozza conservata A');assert.equal(result.outsideClosed,true);assert.equal(result.pointerClosed,true);assert.equal(result.closeButtonClosed,true);
    for(const selection of result.selections){for(const key of ['open','modelVisible','effortVisible','contained','escaped'])assert.equal(selection[key],true,selection.provider+' '+key);assert.equal(selection.draft,'Bozza conservata A');assert.match(selection.label,new RegExp({openai:'OpenAI.*gpt-b.*xhigh',claude:'Claude.*claude-b.*max',grok:'Grok.*grok-a.*low'}[selection.provider]));}
    assert.deepEqual(result.calls,[{conversation:'compact-settings-a',provider:'openai',model:'gpt-b',effort:'xhigh'},{conversation:'compact-settings-a',provider:'claude',model:'claude-b',effort:'max'},{conversation:'compact-settings-a',provider:'grok',model:'grok-a',effort:'low'}]);
    assert.deepEqual([result.saved.provider,result.saved.model,result.saved.effort],['grok','grok-a','low']);
  });

  await test('compact settings popover fits the viewport and context stays beside permissions in broad and 320-pixel panes',async()=>{
    for(const [width,height,narrow] of [[1600,1000,false],[1000,600,true]]){
      win.setContentSize(width,height);
      const result=await page(`(async()=>{
        await fixture.seedSplitChats([{id:'compact-layout-a'},{id:'compact-layout-b'},{id:'compact-layout-c'}]);
        const a=fixture.pane('compact-layout-a');let pane=a;
        if(${narrow}){const b=await fixture.splitChat('compact-layout-b',a,'right');b.scrollIntoView({block:'center',inline:'center'});await fixture.settle();pane=await fixture.splitChat('compact-layout-c',b,'bottom');}
        await fixture.activatePane(pane);const field=name=>fixture.field(pane,name),button=field('chat-provider-button');pane.querySelector('.chat-composer').scrollIntoView({block:'end',inline:'nearest'});await fixture.settle();
        field('chat-context-count').textContent='128k / 200k';button.click();await fixture.settle();const menu=field('chat-provider-menu');
        const controls=[...field('chat-provider-list').querySelectorAll('button'),field('chat-model'),field('chat-effort')].map(control=>{const rect=fixture.rect(control),hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);return {rect,visible:control.checkVisibility(),reachable:hit===control||control.contains(hit)};});
        const before={pane:fixture.rect(pane),menu:fixture.rect(menu),button:fixture.rect(button),context:fixture.rect(field('chat-context-usage')),permission:fixture.rect(field('chat-permission-button')),send:fixture.rect(field('chat-send')),popover:menu.matches(':popover-open'),controls,overflow:menu.scrollWidth>menu.clientWidth+1,
          // Summarize and the subagent archive sit between context and permissions.
          chain:['chat-context-usage','chat-YAAM-compact','chat-subagent-archive','chat-permission-button'].map(name=>({name,node:field(name)})).filter(item=>item.node?.checkVisibility()&&item.node.getBoundingClientRect().width>0).map(item=>({name:item.name,rect:fixture.rect(item.node)}))};
        fixture.compactMenuScreenshotPane=pane;return before;
      })()`);
      assert.equal(result.popover,true);assert.equal(result.overflow,false);assert.ok(result.button.width<=44);if(narrow)assert.ok(result.pane.width>=319&&result.pane.width<400);
      assert.ok(result.menu.left>=0&&result.menu.top>=0&&result.menu.right<=width&&result.menu.bottom<=height,'settings menu escapes viewport: '+JSON.stringify(result.menu));
      for(const control of result.controls){assert.equal(control.visible,true);assert.equal(control.reachable,true,'settings control is clipped or obscured: '+JSON.stringify(control));const r=control.rect;assert.ok(r.left>=result.menu.left&&r.right<=result.menu.right&&r.top>=result.menu.top&&r.bottom<=result.menu.bottom);}
      assert.deepEqual([result.chain[0].name,result.chain.at(-1).name],['chat-context-usage','chat-permission-button']);
      const center=rect=>rect.top+rect.height/2,context=result.chain[0].rect,permission=result.chain.at(-1).rect;
      if(narrow){
        // A compact pane gives context and permissions a complete row above the icon
        // row (app.css, chat-panel max-width 760px); Summarize and the archive sit below.
        assert.ok(Math.abs(center(permission)-center(context))<=3,'context and permissions are not aligned: '+JSON.stringify(result.chain));
        assert.ok(permission.left>=context.right-1,'context and permissions overlap: '+JSON.stringify(result.chain));
        for(const item of result.chain.slice(1,-1))assert.ok(item.rect.top>=context.bottom-1,item.name+' is not on the icon row: '+JSON.stringify(result.chain));
      }else for(let index=1;index<result.chain.length;index++){const previous=result.chain[index-1].rect,next=result.chain[index].rect;
        assert.ok(next.left>=previous.right-1&&next.left-previous.right<=12,'context and permissions are not adjacent: '+JSON.stringify(result.chain));
        assert.ok(Math.abs(center(next)-center(previous))<=3,'context and permissions are not aligned: '+JSON.stringify(result.chain));}
      assert.ok(result.permission.right<=result.send.left||result.permission.top>=result.send.bottom||result.permission.bottom<=result.send.top,'permissions overlap Send');
      fs.writeFileSync(path.join(screenshotRoot,narrow?'YAAM-chat-settings-narrow.png':'YAAM-chat-settings.png'),(await win.webContents.capturePage()).toPNG());
      await page(`(()=>{const pane=fixture.compactMenuScreenshotPane;fixture.field(pane,'chat-provider-menu').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));})()`);
    }
  });

  await test('history drag previews both split directions, cancels cleanly and ignores unsupported drops', async()=>{
    win.setContentSize(1600,1100);
    const result=await page(`(async()=>{
      document.documentElement.style.setProperty('--project-sidebar-width','200px');document.documentElement.style.setProperty('--chat-history-width','235px');
      await fixture.seedSplitChats([{id:'split-preview-a'},{id:'split-preview-b'}]);
      const pane=fixture.pane('split-preview-a'),previews=[];
      for(const edge of ['left','right','top','bottom']){
        const drag=await fixture.beginSplitDrag('split-preview-b',pane,edge);
        const preview=document.querySelector('.chat-drop-preview');
        previews.push({edge,sourceDraggable:drag.source.draggable,payload:drag.dataTransfer.getData('application/x-yaam-chat'),visible:Boolean(preview?.checkVisibility()),actual:preview?.dataset.edge,pane:fixture.rect(pane),preview:preview?fixture.rect(preview):null});
        await fixture.endSplitDrag(drag,false);
      }
      const cancelClean=![...document.querySelectorAll('.chat-drop-preview')].some(node=>node.checkVisibility());
      const foreign=new DataTransfer();foreign.setData('text/plain','split-preview-b');const r=pane.getBoundingClientRect();
      for(const type of ['dragover','drop'])pane.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:foreign,clientX:r.right-30,clientY:r.top+r.height/2}));
      await fixture.settle();return {previews,cancelClean,count:fixture.panes().length,calls:fixture.data.calls.length};
    })()`);
    for(const item of result.previews){
      assert.equal(item.sourceDraggable,true);assert.equal(item.payload,'split-preview-b');assert.equal(item.visible,true);assert.equal(item.actual,item.edge);
      assert.ok(item.preview.left>=item.pane.left-1&&item.preview.right<=item.pane.right+1&&item.preview.top>=item.pane.top-1&&item.preview.bottom<=item.pane.bottom+1);
      if(item.edge==='left'||item.edge==='right'){assert.ok(item.preview.width<item.pane.width*.65);assert.ok(item.preview.height>item.pane.height*.7);}
      else {assert.ok(item.preview.height<item.pane.height*.65);assert.ok(item.preview.width>item.pane.width*.7);}
    }
    assert.equal(result.cancelClean,true);assert.equal(result.count,1);
  });

  await test('nested horizontal and vertical splits close individually and siblings reclaim the available space',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-tree-a'},{id:'split-tree-b'},{id:'split-tree-c'}]);
      const a=fixture.pane('split-tree-a'),b=await fixture.splitChat('split-tree-b',a,'right'),c=await fixture.splitChat('split-tree-c',b,'bottom');
      fixture.splitTreePanes={a,b,c};const initial={a:fixture.rect(a),b:fixture.rect(b),c:fixture.rect(c),axes:[...document.querySelectorAll('#chat-view .chat-split')].map(node=>node.dataset.axis),close:fixture.panes().map(pane=>({visible:pane.querySelector('.chat-pane-close').checkVisibility(),label:pane.querySelector('.chat-pane-close').getAttribute('aria-label')}))};
      const ids=[...document.querySelectorAll('#chat-view [id]')].map(node=>node.id);
      return {initial,uniqueIds:new Set(ids).size===ids.length};
    })()`);
    const {a,b,c}=result.initial;
    assert.deepEqual([...result.initial.axes].sort(),['horizontal','vertical']);assert.equal(result.uniqueIds,true);
    assert.ok(a.right<=b.left+1&&a.right<=c.left+1);assert.ok(b.bottom<=c.top+1);
    assert.ok(Math.abs(a.top-b.top)<=2&&Math.abs(a.bottom-c.bottom)<=2);assert.ok(Math.abs(b.left-c.left)<=2&&Math.abs(b.right-c.right)<=2);
    assert.ok(result.initial.close.every(item=>item.visible&&item.label));
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-split-nested.png'),(await win.webContents.capturePage()).toPNG());
    const closed=await page(`(async()=>{
      const {a,b,c}=fixture.splitTreePanes;b.querySelector('.chat-pane-close').click();await fixture.settle();
      const two={count:fixture.panes().length,a:fixture.rect(a),c:fixture.rect(c),bClosed:!b.isConnected,stored:Boolean(fixture.data.chats['split-tree-b'])};
      a.querySelector('.chat-pane-close').click();await fixture.settle();
      return {two,one:{count:fixture.panes().length,c:fixture.rect(c),splits:document.querySelectorAll('#chat-view .chat-split').length,closeVisible:c.querySelector('.chat-pane-close').checkVisibility(),stored:Boolean(fixture.data.chats['split-tree-a'])}};
    })()`);
    assert.equal(closed.two.count,2);assert.equal(closed.two.bClosed,true);assert.equal(closed.two.stored,true);
    assert.ok(Math.abs(closed.two.c.top-a.top)<=2&&Math.abs(closed.two.c.bottom-a.bottom)<=2);
    assert.equal(closed.one.count,1);assert.equal(closed.one.splits,0);assert.equal(closed.one.closeVisible,false);assert.equal(closed.one.stored,true);
    assert.ok(closed.one.c.width>closed.two.c.width*1.5);assert.ok(Math.abs(closed.one.c.left-a.left)<=2);
  });

  await test('visible panes retain their own drafts, prompt history and minimap while history clicks and repeated drops focus one existing pane',async()=>{
    const result=await page(`(async()=>{
      const messages=prefix=>Array.from({length:6},(_,i)=>[{role:'user',content:prefix+' prompt '+i},{role:'assistant',status:'complete',content:(prefix+' result '+i+'\\n\\n').repeat(20)}]).flat();
      await fixture.seedSplitChats([{id:'split-state-a',messages:messages('A')},{id:'split-state-b',messages:messages('B')}]);
      const a=fixture.pane('split-state-a');fixture.paneInput(a,'Bozza A');
      const b=await fixture.splitChat('split-state-b',a,'right');fixture.paneInput(b,'Bozza B');
      const aInput=fixture.field(a,'chat-input'),bInput=fixture.field(b,'chat-input');
      aInput.setSelectionRange(0,0);aInput.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));
      bInput.setSelectionRange(0,0);bInput.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));
      const recalled=[aInput.value,bInput.value];
      for(const input of [aInput,bInput])input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
      const bThread=fixture.field(b,'chat-thread'),aThread=fixture.field(a,'chat-thread');aThread.scrollTop=aThread.scrollHeight;bThread.scrollTop=bThread.scrollHeight;await fixture.settle();
      const bScroll=bThread.scrollTop,button=a.querySelector('.chat-minimap-item');button.click();
      await fixture.until(()=>aThread.scrollTop<40);await fixture.settle();
      const navigation={a:aThread.scrollTop,b:bThread.scrollTop,bBefore:bScroll};
      await fixture.openQueueChat('split-state-b');const focusedByHistory=document.getElementById('chat-input')===bInput;
      await fixture.splitChat('split-state-a',b,'bottom');const repeated={count:fixture.panes().length,focused:document.getElementById('chat-input')===aInput,aSame:fixture.pane('split-state-a')===a,bSame:fixture.pane('split-state-b')===b};
      const states=[fixture.paneState(a),fixture.paneState(b)];
      const tooltips=[a,b].flatMap((pane,index)=>['chat-kb-add','chat-context-usage'].map(name=>{
        const button=fixture.field(pane,name),rect=button.getBoundingClientRect(),style=getComputedStyle(button,'::before'),matrix=new DOMMatrix(style.transform);
        return {pane:index,name,position:style.position,center:parseFloat(style.left)+parseFloat(style.width)/2+matrix.e,expected:rect.left+rect.width/2,
          bottom:innerHeight-parseFloat(style.bottom)+matrix.f,top:rect.top};
      }));
      fixture.click('#chat-new');await fixture.settle();const afterNew={count:fixture.panes().length,bSame:fixture.pane('split-state-b')===b,bDraft:bInput.value,empty:document.getElementById('chat-input').value};
      await fixture.openQueueChat('split-state-a');const reopened=fixture.paneState(fixture.pane('split-state-a'));
      return {recalled,navigation,focusedByHistory,repeated,states,tooltips,afterNew,reopened};
    })()`);
    assert.deepEqual(result.recalled,['A prompt 5','B prompt 5']);assert.ok(result.navigation.a<40);assert.equal(result.navigation.b,result.navigation.bBefore);assert.equal(result.focusedByHistory,true);
    assert.deepEqual(result.repeated,{count:2,focused:true,aSame:true,bSame:true});assert.deepEqual(result.states.map(state=>state.draft),['Bozza A','Bozza B']);
    for(const [index,prefix] of ['A','B'].entries()){assert.equal(result.states[index].minimap.length,6);assert.ok(result.states[index].minimap.every(text=>text.startsWith(prefix+' prompt ')));}
    for(const tooltip of result.tooltips){assert.equal(tooltip.position,'fixed');assert.ok(Math.abs(tooltip.center-tooltip.expected)<2,'tooltip anchored to another pane: '+JSON.stringify(tooltip));assert.ok(tooltip.bottom<tooltip.top,'tooltip is not above its own control: '+JSON.stringify(tooltip));}
    assert.deepEqual(result.afterNew,{count:2,bSame:true,bDraft:'Bozza B',empty:''});assert.equal(result.reopened.draft,'Bozza A');
  });

  await test('rearranging and closing neighboring panels preserves the live state of embedded previews',async()=>{
    const source='<label>Stato anteprima <input id="preview-state" value="iniziale"></label><button id="preview-counter">0</button><script>let count=0;document.getElementById("preview-counter").onclick=()=>document.getElementById("preview-counter").textContent=String(++count);</script>';
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-frame-a',messages:[{role:'assistant',status:'complete',content:'Anteprima interattiva'}]},{id:'split-frame-b'},{id:'split-frame-c'}]);
      const a=fixture.pane('split-frame-a'),frame=document.createElement('iframe');frame.style.cssText='width:100%;height:80px;flex-shrink:0;border:0';let loads=0;
      frame.addEventListener('load',()=>loads++);frame.srcdoc=${JSON.stringify(source)};a.querySelector('.chat-bubble-assistant').append(frame);
      await fixture.until(()=>loads===1&&Boolean(frame.contentDocument?.getElementById('preview-state')));
      const originalDocument=frame.contentDocument;originalDocument.getElementById('preview-state').value='Valore modificato';originalDocument.getElementById('preview-counter').click();originalDocument.getElementById('preview-counter').click();
      const b=await fixture.splitChat('split-frame-b',a,'right'),c=await fixture.splitChat('split-frame-c',b,'bottom');
      c.querySelector('.chat-pane-close').click();await fixture.settle();b.querySelector('.chat-pane-close').click();await fixture.settle();
      await new Promise(resolve=>setTimeout(resolve,100));
      return {samePane:fixture.pane('split-frame-a')===a,connected:frame.isConnected,sameDocument:frame.contentDocument===originalDocument,loads,
        value:frame.contentDocument?.getElementById('preview-state')?.value,count:frame.contentDocument?.getElementById('preview-counter')?.textContent};
    })()`);
    assert.deepEqual(result,{samePane:true,connected:true,sameDocument:true,loads:1,value:'Valore modificato',count:'2'});
  });

  await test('simultaneously visible providers stream independently and a closed running pane keeps its draft and queue for reopening',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-run-grok',provider:'grok',model:'grok-a',effort:'high'},{id:'split-run-claude'}]);
      const grok=fixture.pane('split-run-grok'),claude=await fixture.splitChat('split-run-claude',grok,'right'),index=fixture.data.calls.length,aborts=fixture.data.aborts.length;
      fixture.paneInput(grok,'GROK_SPLIT_REQUEST',true);await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.paneInput(claude,'CLAUDE_SPLIT_REQUEST',true);await fixture.until(()=>fixture.data.calls.length===index+2);
      fixture.paneInput(grok,'GROK_SPLIT_QUEUED',true);fixture.paneInput(claude,'CLAUDE_SPLIT_QUEUED',true);fixture.paneInput(grok,'Bozza Grok aperta');fixture.paneInput(claude,'Bozza Claude aperta');
      fixture.emit(index,'GROK_SPLIT_PARTIAL');fixture.emit(index+1,'CLAUDE_SPLIT_PARTIAL');fixture.context(index,{used:101,total:100000});fixture.context(index+1,{used:202,total:200000});await fixture.settle();
      const before={grok:fixture.paneState(grok),claude:fixture.paneState(claude)};
      grok.querySelector('.chat-pane-close').click();await fixture.settle();const closed={count:fixture.panes().length,aborts:fixture.data.aborts.length-aborts,claude:fixture.paneState(claude)};
      fixture.finish(index,'GROK_SPLIT_FINISHED');await fixture.until(()=>fixture.data.calls.length===index+3);fixture.emit(index+2,'GROK_SPLIT_QUEUE_PARTIAL');
      const reopened=await fixture.splitChat('split-run-grok',claude,'right');const afterReopen={same:reopened===grok,state:fixture.paneState(reopened),claude:fixture.paneState(claude)};
      fixture.field(claude,'chat-send').click();await fixture.until(()=>!fixture.field(claude,'chat-send').classList.contains('is-stop'));
      const stopped={grok:fixture.paneState(grok),claude:fixture.paneState(claude),aborts:fixture.data.aborts.slice(aborts)};
      fixture.finish(index+2,'GROK_SPLIT_QUEUE_FINISHED');await fixture.until(()=>!fixture.field(grok,'chat-send').classList.contains('is-stop'));
      const row=claude.querySelector('.chat-queue-item');row.querySelector('.chat-queue-icon--delete').parentElement.click();await fixture.settle();
      return {before,closed,afterReopen,stopped,calls:fixture.data.calls.slice(index),savedGrok:fixture.data.chats['split-run-grok'],savedClaude:fixture.data.chats['split-run-claude']};
    })()`);
    assert.deepEqual(result.before.grok.queue,['GROK_SPLIT_QUEUED']);assert.deepEqual(result.before.claude.queue,['CLAUDE_SPLIT_QUEUED']);assert.equal(result.before.grok.running,true);assert.equal(result.before.claude.running,true);
    assert.match(result.before.grok.text,/GROK_SPLIT_PARTIAL/);assert.doesNotMatch(result.before.grok.text,/CLAUDE_SPLIT/);assert.match(result.before.claude.text,/CLAUDE_SPLIT_PARTIAL/);assert.doesNotMatch(result.before.claude.text,/GROK_SPLIT/);
    assert.match(result.before.grok.context,/^101 /);assert.match(result.before.claude.context,/^202 /);assert.equal(result.closed.count,1);assert.equal(result.closed.aborts,0);assert.equal(result.closed.claude.running,true);
    assert.equal(result.afterReopen.same,true);assert.equal(result.afterReopen.state.draft,'Bozza Grok aperta');assert.equal(result.afterReopen.state.running,true);assert.match(result.afterReopen.state.text,/GROK_SPLIT_QUEUE_PARTIAL/);assert.equal(result.afterReopen.claude.draft,'Bozza Claude aperta');
    assert.deepEqual(result.stopped.aborts,[result.calls[1].requestId]);assert.equal(result.stopped.grok.running,true);assert.equal(result.stopped.claude.running,false);assert.deepEqual(result.stopped.claude.queue,['CLAUDE_SPLIT_QUEUED']);
    assert.deepEqual(result.calls.map(call=>[call.conversationId,call.provider,call.model,call.effort]),[['split-run-grok','grok','grok-a','high'],['split-run-claude','claude','claude-a','medium'],['split-run-grok','grok','grok-a','high']]);
    assert.match(result.calls[2].prompt,/GROK_SPLIT_FINISHED/);assert.doesNotMatch(JSON.stringify(result.savedGrok),/CLAUDE_SPLIT/);assert.doesNotMatch(JSON.stringify(result.savedClaude),/GROK_SPLIT/);
  });

  await test('renaming and deleting a displayed history chat updates its pane and preserves the other pane',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-rename-a',identifier:{custom:'SplitA'},messages:[{role:'user',content:'Messaggio A conservato'}]},{id:'split-rename-b',messages:[{role:'user',content:'Messaggio B conservato'}]}]);
      const a=fixture.pane('split-rename-a'),b=await fixture.splitChat('split-rename-b',a,'right');fixture.paneInput(a,'Bozza A conservata');fixture.paneInput(b,'Bozza B conservata');
      await fixture.openRename('split-rename-a');fixture.renameInput('Pannello rinominato');fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-dialog').open);
      const composerTitles = [a, b].map(pane => fixture.field(pane, 'chat-composer-title').textContent);
      const renamed={heading:a.querySelector('.chat-pane-title').textContent.trim(),saved:fixture.data.chats['split-rename-a'].title,active:document.getElementById('chat-input')===fixture.field(b,'chat-input'),draft:fixture.field(a,'chat-input').value};
      fixture.click('#chat-history-list [data-chat-id="split-rename-a"] .chat-history-delete');await fixture.until(()=>!fixture.data.chats['split-rename-a']);await fixture.settle();
      return {renamed,composerTitles,deleted:!document.querySelector('#chat-history-list [data-chat-id="split-rename-a"]'),aClosed:!a.isConnected,count:fixture.panes().length,bSame:fixture.pane('split-rename-b')===b,b:fixture.paneState(b)};
    })()`);
    assert.deepEqual(result.composerTitles, ['Pannello rinominato', 'split-rename-b']);
    assert.deepEqual(result.renamed,{heading:'Pannello rinominato',saved:'Pannello rinominato',active:true,draft:'Bozza A conservata'});assert.equal(result.deleted,true);assert.equal(result.aClosed,true);assert.equal(result.count,1);assert.equal(result.bSame,true);assert.equal(result.b.draft,'Bozza B conservata');assert.match(result.b.text,/Messaggio B conservato/);
  });

  await test('followups and Quote from an inactive pane write only to that message’s own composer',async()=>{
    const followup=':codex-followup[Continua qui]{prompt="Continua la conversazione A."}';
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-origin-a',messages:[{role:'user',content:'Testo citabile di A'},{role:'assistant',status:'complete',content:${JSON.stringify(followup)}}]},{id:'split-origin-b',messages:[{role:'user',content:'Testo citabile di B'}]}]);
      const a=fixture.pane('split-origin-a'),b=await fixture.splitChat('split-origin-b',a,'right'),calls=fixture.data.calls.length;
      fixture.paneInput(a,'Bozza origine A');fixture.paneInput(b,'Bozza origine B');
      window.YAAMChat.composeQuote('Citazione indipendente di B');
      a.querySelector('.markdown-followup').click();await fixture.settle();const followupState={a:fixture.field(a,'chat-input').value,b:fixture.field(b,'chat-input').value};
      await fixture.activatePane(b);
      const node=a.querySelector('.chat-msg--user .chat-bubble-text');fixture.field(a,'chat-thread').scrollTop=0;await fixture.settle();
      const range=document.createRange();range.selectNodeContents(node);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
      const r=range.getBoundingClientRect();node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:r.left+Math.min(20,r.width/2),clientY:r.top+r.height/2}));
      fixture.clickQuote();await fixture.settle();selection.removeAllRanges();
      return {followupState,quoteState:{a:fixture.field(a,'chat-input').value,b:fixture.field(b,'chat-input').value,quotesA:fixture.quotes(a),quotesB:fixture.quotes(b)},calls:fixture.data.calls.length-calls};
    })()`);
    assert.deepEqual(result.followupState,{a:'Bozza origine A\n\nContinua la conversazione A.',b:'Bozza origine B'});
    assert.equal(result.quoteState.a,result.followupState.a);assert.equal(result.quoteState.b,'Bozza origine B');assert.deepEqual(result.quoteState.quotesA,['"Testo citabile di A"']);assert.deepEqual(result.quoteState.quotesB,['"Citazione indipendente di B"']);assert.equal(result.calls,0);
  });

  await test('immutable quote blocks and remove controls fit a 320-pixel nested split pane without hiding the prompt or send button',async()=>{
    win.setContentSize(1000,600);
    try {
      const result=await page(`(async()=>{
        await fixture.seedSplitChats([{id:'quote-narrow-a'},{id:'quote-narrow-b'},{id:'quote-narrow-c'}]);
        const a=fixture.pane('quote-narrow-a'),b=await fixture.splitChat('quote-narrow-b',a,'right');b.scrollIntoView({block:'center',inline:'center'});await fixture.settle();const c=await fixture.splitChat('quote-narrow-c',b,'bottom');
        fixture.paneInput(c,'Bozza nel pannello stretto');const controller=window.YAAMChat.forElement(fixture.field(c,'chat-input'));
        controller.composeQuote(Array.from({length:20},(_,i)=>'Riga '+i+' '+ 'Citazione molto lunga da mantenere leggibile. '.repeat(8)).join('\\n'));controller.composeQuote('Seconda citazione del pannello stretto.');await fixture.settle();
        c.scrollIntoView({block:'center',inline:'center'});await fixture.settle();const holder=fixture.field(c,'chat-quotes'),text=c.querySelector('.chat-composer-quote-text');holder.scrollTop=holder.scrollHeight;text.scrollTop=text.scrollHeight;await fixture.settle();
        const metrics={pane:fixture.rect(c),quotes:fixture.rect(holder),input:fixture.rect(fixture.field(c,'chat-input')),send:fixture.rect(fixture.field(c,'chat-send')),buttons:[...c.querySelectorAll('.chat-composer-quote-remove')].map(fixture.rect),quoteCount:fixture.quotes(c).length,textScroll:text.scrollTop,holderScroll:holder.scrollTop,otherQuotes:[fixture.quotes(a),fixture.quotes(b)],text:fixture.field(c,'chat-input').value,overflow:c.scrollWidth>c.clientWidth+1};
        fixture.quoteNarrowPane=c;return metrics;
      })()`);
      assert.ok(result.pane.width>=319&&result.pane.width<400);assert.equal(result.quoteCount,2);assert.ok(result.textScroll>0||result.holderScroll>0);assert.deepEqual(result.otherQuotes,[[],[]]);assert.equal(result.text,'Bozza nel pannello stretto');assert.equal(result.overflow,false);
      for(const key of ['quotes','input','send']){const r=result[key];assert.ok(r.left>=result.pane.left-1&&r.right<=result.pane.right+1,key+' width');assert.ok(r.top>=result.pane.top-1&&r.bottom<=result.pane.bottom+1,key+' height');}
      assert.ok(result.quotes.bottom<=result.input.top+1);assert.ok(result.input.bottom<=result.send.top+1);for(const button of result.buttons)assert.ok(button.left>=result.pane.left-1&&button.right<=result.pane.right+1);
      fs.writeFileSync(path.join(screenshotRoot,'YAAM-quote-composer-split-320.png'),(await win.webContents.capturePage()).toPNG());
    } finally {
      await page(`(async()=>{while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}})()`);
      win.setContentSize(1100,720);
    }
  });

  await test('Paste and message Delete keep the target pane when another composer was active',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-menu-a',messages:[{role:'user',content:'Messaggio A da eliminare'},{role:'assistant',status:'complete',content:'Risposta A conservata'}]},{id:'split-menu-b',messages:[{role:'user',content:'Messaggio B intatto'}]}]);
      const a=fixture.pane('split-menu-a'),b=await fixture.splitChat('split-menu-b',a,'right'),inputA=fixture.field(a,'chat-input'),inputB=fixture.field(b,'chat-input');
      fixture.paneInput(a,'Bozza A');fixture.paneInput(b,'Bozza B');let pastedInto=null;
      const originalPaste=window.YAAM.pasteChatText;window.YAAM.pasteChatText=()=>{pastedInto=document.activeElement===inputA?'A':document.activeElement===inputB?'B':'other';document.execCommand('insertText',false,'TESTO INCOLLATO');return {ok:true}};
      inputA.setSelectionRange(6,7);const r=inputA.getBoundingClientRect();inputA.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:r.left+20,clientY:r.top+15}));
      const pasteVisible=!document.getElementById('chat-input-menu').classList.contains('hidden');document.querySelector('#chat-input-menu [data-chat-input-action="paste"]').click();await fixture.settle();
      window.YAAM.pasteChatText=originalPaste;const pasted={a:inputA.value,b:inputB.value,pastedInto,visible:pasteVisible};
      await fixture.activatePane(b);getSelection().removeAllRanges();const message=a.querySelector('.chat-msg--user'),text=message.querySelector('.chat-bubble-text');
      text.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:0,clientY:0}));
      const menu=document.getElementById('chat-media-menu'),deleteVisible=!menu.classList.contains('hidden')&&Boolean(menu.querySelector('[data-chat-media-action="delete"]'));
      menu.querySelector('[data-chat-media-action="delete"]').click();await fixture.until(()=>fixture.data.chats['split-menu-a'].messages.length===1);
      return {pasted,deleteVisible,a:fixture.paneState(a),b:fixture.paneState(b),savedA:fixture.data.chats['split-menu-a'].messages,savedB:fixture.data.chats['split-menu-b'].messages};
    })()`);
    assert.deepEqual(result.pasted,{a:'Bozza TESTO INCOLLATO',b:'Bozza B',pastedInto:'A',visible:true});assert.equal(result.deleteVisible,true);
    assert.deepEqual(result.savedA,[{role:'assistant',status:'complete',content:'Risposta A conservata'}]);assert.deepEqual(result.savedB,[{role:'user',content:'Messaggio B intatto'}]);
    assert.doesNotMatch(result.a.text,/Messaggio A da eliminare/);assert.match(result.a.text,/Risposta A conservata/);assert.match(result.b.text,/Messaggio B intatto/);assert.equal(result.b.draft,'Bozza B');
  });

  await test('a delayed history drag cannot reopen a chat deleted before its load completes',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-load-existing',messages:[{role:'user',content:'Chat conservata'}]},{id:'split-load-deleted',messages:[{role:'user',content:'Chat eliminata durante il caricamento'}]}]);
      const existing=fixture.pane('split-load-existing'),originalLoad=window.YAAM.loadChat,stale=JSON.parse(JSON.stringify(fixture.data.chats['split-load-deleted']));let resolveLoad;
      fixture.paneInput(existing,'Bozza da mantenere');window.YAAM.loadChat=id=>id==='split-load-deleted'?new Promise(resolve=>{resolveLoad=resolve}):originalLoad(id);
      try{
        const drag=await fixture.beginSplitDrag('split-load-deleted',existing,'right');await fixture.endSplitDrag(drag);await fixture.until(()=>Boolean(resolveLoad));
        fixture.click('#chat-history-list [data-chat-id="split-load-deleted"] .chat-history-delete');await fixture.until(()=>!fixture.data.chats['split-load-deleted']);
        resolveLoad({ok:true,chat:stale});await fixture.settle();await fixture.settle();
        return {count:fixture.panes().length,existingSame:fixture.pane('split-load-existing')===existing,deletedPane:Boolean(fixture.pane('split-load-deleted')),
          deletedData:Boolean(fixture.data.chats['split-load-deleted']),deletedHistory:Boolean(document.querySelector('#chat-history-list [data-chat-id="split-load-deleted"]')),draft:fixture.field(existing,'chat-input').value};
      }finally{window.YAAM.loadChat=originalLoad;}
    })()`);
    assert.deepEqual(result,{count:1,existingSame:true,deletedPane:false,deletedData:false,deletedHistory:false,draft:'Bozza da mantenere'});
  });

  for (const splitHeight of [1100,900]) {
  await test('a short split pane fits eight images, sixteen knowledge items and five queued prompts at 1600x'+splitHeight,async()=>{
    win.setContentSize(1600,splitHeight);
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-stress-a-${splitHeight}'},{id:'split-stress-b-${splitHeight}'},{id:'split-stress-c-${splitHeight}'}]);
      const a=fixture.pane('split-stress-a-${splitHeight}'),b=await fixture.splitChat('split-stress-b-${splitHeight}',a,'right');await fixture.splitChat('split-stress-c-${splitHeight}',b,'bottom');await fixture.activatePane(b);
      fixture.installImagePreviewMock();const originalChoose=window.YAAM.chooseChatFiles;
      window.YAAM.chooseChatFiles=async()=>Array.from({length:8},(_,i)=>({name:'Immagine di riferimento '+i+'.png',path:'/offline/split-reference-'+i+'.png'}));
      fixture.data.kb=Array.from({length:16},(_,i)=>({kind:'file',name:'Knowledge reference with a long filename '+i+'.md',path:'docs/split-reference-'+i+'.md'}));
      fixture.field(b,'chat-kb-add').click();const index=fixture.data.calls.length;
      fixture.paneInput(b,'Analizza i riferimenti nel pannello corto.',true);await fixture.until(()=>fixture.data.calls.length===index+1);
      fixture.emit(index,'Risposta in corso nel pannello superiore.');
      for(let i=0;i<5;i++)fixture.paneInput(b,'Confronta il contenuto di tutti i riferimenti, richiesta in coda '+i,true);
      fixture.field(b,'chat-attach').click();await fixture.until(()=>b.querySelectorAll('.chat-file-preview-open').length===8);
      fixture.paneInput(b,'Una bozza su più righe\\ncon immagini da confrontare\\nmentre il modello risponde\\ne altre richieste sono in coda\\ncon sedici riferimenti della base di conoscenza.');await fixture.settle();
      const context=b.querySelector('.chat-composer-context'),kb=fixture.field(b,'chat-kb-list');context.scrollTop=0;
      const metrics={pane:fixture.rect(b),thread:fixture.rect(fixture.field(b,'chat-thread')),composer:fixture.rect(b.querySelector('.chat-composer')),box:fixture.rect(b.querySelector('.chat-composer-box')),
        input:fixture.rect(fixture.field(b,'chat-input')),send:fixture.rect(fixture.field(b,'chat-send')),enqueue:fixture.rect(fixture.field(b,'chat-enqueue')),
        provider:fixture.rect(fixture.field(b,'chat-provider-button')),permission:fixture.rect(fixture.field(b,'chat-permission-button')),context:fixture.rect(context),
        preview:fixture.rect(b.querySelector('.chat-file-preview-open')),queue:fixture.rect(fixture.field(b,'chat-queue')),queueHeading:fixture.rect(b.querySelector('.chat-queue-heading')),
        minimap:fixture.rect(fixture.field(b,'chat-minimap')),minimapList:fixture.rect(fixture.field(b,'chat-minimap-list')),minimapButton:fixture.rect(b.querySelector('.chat-minimap-item')),
        contextScrollable:context.scrollHeight>context.clientHeight+1,kbCount:b.querySelectorAll('.chat-kb-item').length,images:b.querySelectorAll('.chat-file-preview-open').length,queued:b.querySelectorAll('.chat-queue-item').length};
      context.scrollTop=context.scrollHeight;kb.scrollTop=kb.scrollHeight;await fixture.settle();metrics.kbAfterScroll=fixture.rect(kb);metrics.lastKnowledge=fixture.rect(kb.querySelector('.chat-kb-item:last-child'));
      fixture.splitStressMetrics=metrics;fixture.splitStressCleanup={pane:b,index,originalChoose};context.scrollTop=0;await fixture.settle();
      fixture.setOffline(true);
      try {
        await fixture.settle();
        const alert=fixture.rect(fixture.field(b,'chat-offline')),box=fixture.rect(b.querySelector('.chat-composer-box'));
        const queue=fixture.rect(fixture.field(b,'chat-queue')),send=fixture.field(b,'chat-send');
        metrics.offline={alert,box,queue,stop:!send.disabled&&send.classList.contains('is-stop')};
      } finally { fixture.setOffline(false); }
      return metrics;
    })()`);
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-split-stress-'+splitHeight+'.png'),(await win.webContents.capturePage()).toPNG());
    await page(`(async()=>{const {pane,index,originalChoose}=fixture.splitStressCleanup;
      for(const item of [...pane.querySelectorAll('.chat-queue-item')])item.querySelector('.chat-queue-icon--delete').parentElement.click();
      fixture.finish(index,'Riferimenti analizzati.');await fixture.until(()=>!fixture.field(pane,'chat-send').classList.contains('is-stop'));window.YAAM.chooseChatFiles=originalChoose;
    })()`);
    process.stdout.write('SPLIT_STRESS_LAYOUT '+JSON.stringify({windowHeight:splitHeight,...result})+'\n');
    assert.equal(result.images,8);assert.equal(result.kbCount,16);assert.equal(result.queued,5);assert.ok(result.pane.height<600);
    assert.ok(result.thread.height>=60,'short panel leaves no room for messages: '+result.thread.height);
    assert.ok(result.minimapList.height>=24,'short panel leaves no clickable minimap entries: '+JSON.stringify(result.minimapList));
    assert.ok(result.minimapButton.top>=result.minimapList.top-1&&result.minimapButton.bottom<=result.minimapList.bottom+1,'minimap shortcut is clipped vertically: '+JSON.stringify({list:result.minimapList,button:result.minimapButton}));
    assert.ok(result.minimapList.top>=result.thread.top-1&&result.minimapList.bottom<=result.thread.bottom+1,'minimap list extends outside the transcript');
    assert.ok(result.thread.bottom<=result.composer.top+1);assert.ok(result.context.bottom<=result.input.top+1);assert.ok(result.input.bottom<=result.provider.top+1);
    assert.ok(result.queue.height>=result.queueHeading.height+24,'queue actions have no visible space');assert.equal(result.contextScrollable,true);
    const {alert,box,queue,stop}=result.offline;
    assert.ok(stop&&alert.height>0&&queue.bottom<=alert.top&&alert.bottom<=box.top,'offline warning overlaps the queue or input');
    assert.ok(box.bottom<=result.pane.bottom+1,'offline warning pushed controls out of the pane: '+JSON.stringify(result.offline));
    assert.ok(result.preview.height>=24&&result.preview.top>=result.context.top-1&&result.preview.bottom<=result.context.bottom+1,'first preview control is clipped');
    assert.ok(result.lastKnowledge.top>=result.context.top-1&&result.lastKnowledge.bottom<=result.context.bottom+1,'last knowledge item cannot be reached by scrolling');
    for(const key of ['composer','box','input','send','enqueue','provider','permission','queue']){
      const r=result[key];assert.ok(r.left>=result.pane.left-1&&r.right<=result.pane.right+1,key+' exceeds pane width');assert.ok(r.top>=result.pane.top-1&&r.bottom<=result.pane.bottom+1,key+' exceeds pane height');
    }
  });
  }

  await test('split panes keep messages and composers separate when the window is too small for every panel',async()=>{
    win.setContentSize(1000,600);
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'split-narrow-a',messages:[{role:'user',content:'A richiesta visibile'}]},{id:'split-narrow-b',messages:[{role:'user',content:'B richiesta visibile'}]},{id:'split-narrow-c',messages:[{role:'user',content:'C richiesta visibile'}]}]);
      const a=fixture.pane('split-narrow-a'),b=await fixture.splitChat('split-narrow-b',a,'right');
      // Scroll the workspace to expose the chosen pane before its next drop.
      b.scrollIntoView({block:'center',inline:'center'});await fixture.settle();await fixture.splitChat('split-narrow-c',b,'bottom');
      const panes=fixture.panes().map(pane=>({pane:fixture.rect(pane),thread:fixture.rect(fixture.field(pane,'chat-thread')),composer:fixture.rect(pane.querySelector('.chat-composer')),input:fixture.rect(fixture.field(pane,'chat-input')),send:fixture.rect(fixture.field(pane,'chat-send')),overflow:pane.scrollWidth>pane.clientWidth+1}));
      const scrollable=[...document.querySelectorAll('#chat-view, #chat-view *')].filter(node=>{const css=getComputedStyle(node);return /(auto|scroll)/.test(css.overflowX+' '+css.overflowY)&&(node.scrollWidth>node.clientWidth+1||node.scrollHeight>node.clientHeight+1)}).length;
      return {panes,scrollable};
    })()`);
    assert.equal(result.panes.length,3);assert.ok(result.scrollable>0);
    for(const item of result.panes){
      assert.ok(item.pane.width>=319&&item.pane.height>=447);assert.equal(item.overflow,false);
      assert.ok(item.thread.bottom<=item.composer.top+1);assert.ok(item.input.left>=item.pane.left-1&&item.input.right<=item.pane.right+1);assert.ok(item.send.left>=item.pane.left-1&&item.send.right<=item.pane.right+1);
      assert.ok(item.send.width>=24&&item.send.height>=24);assert.ok(item.composer.bottom<=item.pane.bottom+1);
    }
    for(let i=0;i<result.panes.length;i++)for(let j=i+1;j<result.panes.length;j++){
      const a=result.panes[i].pane,b=result.panes[j].pane;assert.ok(a.right<=b.left+1||b.right<=a.left+1||a.bottom<=b.top+1||b.bottom<=a.top+1,'Split panels overlap');
    }
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-split-narrow.png'),(await win.webContents.capturePage()).toPNG());
    await page(`(async()=>{while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}})()`);
    win.setContentSize(1100,720);
  });

  await test('permission modes persist per conversation and queued turns keep their selected mode',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'mode-ask',provider:'grok',model:'grok-a'},{id:'mode-auto',permissionMode:'auto'}]);
      const a=fixture.pane('mode-ask'),b=await fixture.splitChat('mode-auto',a,'right');
      const selected=pane=>window.YAAMChat.forElement(fixture.field(pane,'chat-input')).selection.permissionMode;
      const mode=(pane,value)=>{
        const provider=window.YAAMChat.forElement(fixture.field(pane,'chat-input')).selection.provider;
        const native=ChatPermissions.decode(provider,value);
        for(const axis of ['mode','sandbox','reviewer'])if(native[axis]!==undefined)fixture.field(pane,'chat-permission-'+axis).value=native[axis];
        fixture.field(pane,'chat-permission-mode').dispatchEvent(new Event('change',{bubbles:true}));
      };
      const initial=[selected(a),selected(b)];
      const start=fixture.data.calls.length,aborts=fixture.data.aborts.length;
      fixture.paneInput(a,'Primo turno con approvazione',true);fixture.paneInput(b,'Primo turno automatico',true);await fixture.until(()=>fixture.data.calls.length===start+2);
      fixture.paneInput(a,'Accodato con approvazione',true);mode(a,'grok:auto:strict');fixture.paneInput(a,'Accodato automatico',true);mode(a,'ask');
      const queued=[...a.querySelectorAll('.chat-queue-item')].find(row=>row.textContent.includes('Accodato automatico'));
      queued.querySelector('.chat-queue-icon--edit').parentElement.click();await fixture.settle();const editing=selected(a);
      fixture.field(a,'chat-queue-edit-cancel').click();await fixture.settle();const restored=selected(a);
      fixture.finish(start,'Prima risposta');await fixture.until(()=>fixture.data.calls.length===start+3);fixture.finish(start+2,'Seconda risposta');await fixture.until(()=>fixture.data.calls.length===start+4);
      fixture.finish(start+3,'Terza risposta');fixture.finish(start+1,'Risposta automatica');await fixture.until(()=>!fixture.field(a,'chat-send').classList.contains('is-stop')&&!fixture.field(b,'chat-send').classList.contains('is-stop'));
      await fixture.activatePane(b);fixture.click('#chat-new');await fixture.settle();
      return {initial,editing,restored,calls:fixture.data.calls.slice(start).map(call=>[call.conversationId,call.permissionMode]),saved:[fixture.data.chats['mode-ask'].permissionMode,fixture.data.chats['mode-auto'].permissionMode],inherited:selected(document.getElementById('chat-input').closest('.chat-pane')),aborts:fixture.data.aborts.length-aborts,
        labels:[...document.getElementById('chat-permission-mode').options].map(option=>option.textContent),values:[...document.getElementById('chat-permission-mode').options].map(option=>option.value),aria:document.getElementById('chat-permission-button').getAttribute('aria-label')};
    })()`);
    assert.deepEqual(result.initial,['grok:default:configured','claude:bypassPermissions']);assert.equal(result.editing,'grok:default:configured');assert.equal(result.restored,'grok:default:configured');
    assert.deepEqual(result.calls,[['mode-ask','grok:default:configured'],['mode-auto','claude:bypassPermissions'],['mode-ask','grok:default:configured'],['mode-ask','grok:default:configured']]);assert.deepEqual(result.saved,['grok:default:configured','claude:bypassPermissions']);assert.equal(result.inherited,'claude:bypassPermissions');assert.equal(result.aborts,0);
    assert.deepEqual(result.values,['manual','acceptEdits','plan','auto','dontAsk','bypassPermissions']);assert.equal(result.labels[0],'Chiedi approvazione · manual');assert.match(result.aria,/^Permessi/);
  });

  await test('native approvals and multi-question forms stay outside activity and retain answers across parked panes',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'interaction-approval'},{id:'interaction-question',provider:'grok',model:'grok-a',permissionMode:'auto'}]);
      const a=fixture.pane('interaction-approval'),b=await fixture.splitChat('interaction-question',a,'right'),start=fixture.data.calls.length,responses=fixture.data.interactionResponses.length;
      fixture.paneInput(a,'Richiesta con permesso',true);fixture.paneInput(b,'Richiesta con domande',true);await fixture.until(()=>fixture.data.calls.length===start+2);
      fixture.emit(start,'<<<YAAM_THINK>>>\\nRagionamento nascosto\\n<<<END_YAAM_THINK>>>\\n');
      fixture.interaction(start,{id:'approval-one',kind:'permission',title:'<img src=x onerror=alert(1)>',detail:'Permesso per leggere un file.',tool:'read_file'});
      fixture.interaction(start+1,{id:'questions-one',kind:'question',questions:[{id:'style',header:'Stile',question:'Quale stile?',options:[{label:'Realistico',description:'Dettagli fotografici'},{label:'Cartoon',description:'Linee semplici'}]},{id:'formats',question:'Quali formati?',multiSelect:true,options:[{label:'PNG'},{label:'SVG'}]}]});await fixture.settle();
      const permission=a.querySelector('.chat-interaction'),question=b.querySelector('.chat-interaction'),fields=question.querySelectorAll('fieldset');
      const before={autoResponses:fixture.data.interactionResponses.length-responses,escapedTitle:permission.querySelector('h3').textContent,images:permission.querySelectorAll('img').length,outside:!permission.closest('details'),closed:a.querySelector('.chat-activity').open===false,
        waiting:[a.querySelector('.chat-thinking-label').textContent,b.querySelector('.chat-thinking-label').textContent],disabled:question.querySelector('[data-chat-interaction-action="answer"]').disabled};
      fields[0].querySelector('input[value="Realistico"]').click();const free=fields[0].querySelector('textarea');free.value='Acquerello';free.dispatchEvent(new Event('input',{bubbles:true}));
      fields[1].querySelector('input[value="PNG"]').click();fields[1].querySelector('input[value="SVG"]').click();fields[1].querySelector('textarea').value='PDF';fields[1].querySelector('textarea').dispatchEvent(new Event('input',{bubbles:true}));
      fixture.emit(start+1,'Il modello attende la scelta.');await fixture.settle();const sameOnStream=question===b.querySelector('.chat-interaction');
      b.querySelector('.chat-pane-close').click();await fixture.settle();await fixture.splitChat('interaction-question',a,'right');
      const retained={same:question===b.querySelector('.chat-interaction'),free:b.querySelector('fieldset textarea').value,checked:[...fields[0].querySelectorAll('input:checked')].length};
      question.querySelector('[data-chat-interaction-action="answer"]').click();await fixture.until(()=>fixture.data.interactionResponses.length===responses+1&&!b.querySelector('.chat-interaction'));
      const otherStillPending=Boolean(a.querySelector('.chat-interaction'));
      permission.querySelector('[data-chat-interaction-action="allow"]').click();await fixture.until(()=>fixture.data.interactionResponses.length===responses+2&&!a.querySelector('.chat-interaction'));
      fixture.finish(start,'Approvato');fixture.finish(start+1,'Risposte ricevute');await fixture.until(()=>!fixture.field(a,'chat-send').classList.contains('is-stop')&&!fixture.field(b,'chat-send').classList.contains('is-stop'));
      const saved=JSON.stringify([fixture.data.chats['interaction-approval'],fixture.data.chats['interaction-question']]);
      return {before,sameOnStream,retained,otherStillPending,responses:fixture.data.interactionResponses.slice(responses),requestIds:fixture.data.calls.slice(start).map(call=>call.requestId),savedContainsApproval:saved.includes('approval-one')||saved.includes('questions-one'),remaining:document.querySelectorAll('.chat-interaction').length};
    })()`);
    assert.deepEqual(result.before,{autoResponses:0,escapedTitle:'<img src=x onerror=alert(1)>',images:0,outside:true,closed:true,waiting:['In attesa di approvazione…','In attesa della tua risposta…'],disabled:true});
    assert.equal(result.sameOnStream,true);assert.deepEqual(result.retained,{same:true,free:'Acquerello',checked:0});assert.equal(result.otherStillPending,true);
    assert.deepEqual(result.responses,[{requestId:result.requestIds[1],interactionId:'questions-one',decision:'allow',answers:{style:['Acquerello'],formats:['PNG','SVG','PDF']}},{requestId:result.requestIds[0],interactionId:'approval-one',decision:'allow'}]);
    assert.equal(result.savedContainsApproval,false);assert.equal(result.remaining,0);
  });

  await test('Stop cancels approvals and stale replies cannot answer a later run or another pane',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'interaction-stop'},{id:'interaction-unaffected'}]);
      const a=fixture.pane('interaction-stop'),b=await fixture.splitChat('interaction-unaffected',a,'right'),start=fixture.data.calls.length,responses=fixture.data.interactionResponses.length;
      fixture.paneInput(a,'Attendi approvazione',true);fixture.paneInput(b,'Richiesta indipendente',true);await fixture.until(()=>fixture.data.calls.length===start+2);
      fixture.interaction(start,{id:'old-approval',kind:'permission',detail:'Prima operazione'});fixture.interaction(start+1,{id:'other-approval',kind:'permission',detail:'Operazione indipendente'});await fixture.settle();
      const oldCard=a.querySelector('.chat-interaction'),oldButton=oldCard.querySelector('[data-chat-interaction-action="allow"]');fixture.data.holdInteractionResponse=true;oldButton.click();await fixture.until(()=>fixture.data.pendingInteractionResponses.length===1);
      fixture.field(a,'chat-send').click();await fixture.until(()=>!fixture.field(a,'chat-send').classList.contains('is-stop'));const afterStop={a:a.querySelectorAll('.chat-interaction').length,b:b.querySelectorAll('.chat-interaction').length};
      fixture.data.pendingInteractionResponses.shift()({ok:false,errorKey:'Could not send the response.'});delete fixture.data.holdInteractionResponse;fixture.interaction(start,{id:'old-approval',kind:'permission',detail:'Notifica tardiva'});await fixture.settle();
      fixture.paneInput(a,'Nuova richiesta dopo Stop',true);await fixture.until(()=>fixture.data.calls.length===start+3);fixture.interaction(start+2,{id:'new-approval',kind:'permission',detail:'Nuova operazione'});await fixture.settle();oldButton.click();
      const beforeDeny=fixture.data.interactionResponses.length-responses;a.querySelector('[data-chat-interaction-action="deny"]').click();await fixture.until(()=>fixture.data.interactionResponses.length===responses+2&&!a.querySelector('.chat-interaction'));
      fixture.interaction(start+1,{id:'other-approval',kind:'permission',status:'resolved'});await fixture.settle();
      fixture.finish(start+1,'Indipendente conclusa');fixture.finish(start+2,'Operazione negata');await fixture.until(()=>!fixture.field(a,'chat-send').classList.contains('is-stop')&&!fixture.field(b,'chat-send').classList.contains('is-stop'));
      return {afterStop,beforeDeny,responses:fixture.data.interactionResponses.slice(responses),requestIds:fixture.data.calls.slice(start).map(call=>call.requestId),errors:a.querySelectorAll('.chat-error,.chat-interaction-error:not([hidden])').length,remaining:document.querySelectorAll('.chat-interaction').length};
    })()`);
    assert.deepEqual(result.afterStop,{a:0,b:1});assert.equal(result.beforeDeny,1);assert.deepEqual(result.responses,[{requestId:result.requestIds[0],interactionId:'old-approval',decision:'allow'},{requestId:result.requestIds[2],interactionId:'new-approval',decision:'deny'}]);assert.equal(result.errors,0);assert.equal(result.remaining,0);
  });

  await test('question responses can be retried after an IPC failure and native cards fit the narrowest split',async()=>{
    win.setContentSize(1000,600);
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'interaction-narrow-a'},{id:'interaction-narrow-b'},{id:'interaction-narrow-c'}]);
      const a=fixture.pane('interaction-narrow-a'),b=await fixture.splitChat('interaction-narrow-b',a,'right');b.scrollIntoView({block:'center',inline:'center'});await fixture.settle();const c=await fixture.splitChat('interaction-narrow-c',b,'bottom');
      const start=fixture.data.calls.length,responses=fixture.data.interactionResponses.length;fixture.paneInput(c,'Richiesta nel pannello stretto',true);await fixture.until(()=>fixture.data.calls.length===start+1);fixture.paneInput(c,'Messaggio successivo in bozza');
      fixture.interaction(start,{id:'narrow-question',kind:'question',title:'Serve una tua risposta',detail:'Un percorso molto lungo: '+('abcdefghij/'.repeat(100)),questions:[{id:'answer',question:'Quale risultato vuoi?',options:[{label:'Un risultato completo con una descrizione molto lunga'}]}]});await fixture.settle();
      const card=c.querySelector('.chat-interaction'),input=card.querySelector('textarea');input.value='Una risposta libera';input.dispatchEvent(new Event('input',{bubbles:true}));fixture.data.interactionResponseResult={ok:false,errorKey:'Could not send the response.'};card.querySelector('[data-chat-interaction-action="answer"]').click();await fixture.until(()=>!card.querySelector('.chat-interaction-error').hidden);
      const retry={text:card.querySelector('.chat-interaction-error').textContent,value:input.value,enabled:!card.querySelector('[data-chat-interaction-action="answer"]').disabled};
      const metrics={pane:fixture.rect(c),thread:fixture.rect(fixture.field(c,'chat-thread')),card:fixture.rect(card),permission:fixture.rect(fixture.field(c,'chat-permission-button')),attach:fixture.rect(fixture.field(c,'chat-attach')),send:fixture.rect(fixture.field(c,'chat-send')),enqueue:fixture.rect(fixture.field(c,'chat-enqueue')),composer:fixture.rect(c.querySelector('.chat-composer')),overflow:card.scrollWidth>card.clientWidth+1};
      delete fixture.data.interactionResponseResult;card.querySelector('[data-chat-interaction-action="answer"]').click();await fixture.until(()=>fixture.data.interactionResponses.length===responses+2&&!c.querySelector('.chat-interaction'));
      fixture.interaction(start,{id:'declined-question',kind:'question',title:'Question from the model',questions:[{id:'optional',question:'Vuoi aggiungere altri dettagli?',options:[{label:'Continue'},{label:'Cancel'}]}]});await fixture.settle();
      const decline=c.querySelector('[data-chat-interaction-action="deny"]');const declineState={label:decline.textContent,enabled:!decline.disabled,answerDisabled:c.querySelector('[data-chat-interaction-action="answer"]').disabled,title:c.querySelector('.chat-interaction h3').textContent};
      decline.click();await fixture.until(()=>fixture.data.interactionResponses.length===responses+3&&!c.querySelector('.chat-interaction'));fixture.finish(start,'Risposta acquisita');await fixture.until(()=>!fixture.field(c,'chat-send').classList.contains('is-stop'));
      return {retry,metrics,declineState,responses:fixture.data.interactionResponses.slice(responses)};
    })()`);
    assert.deepEqual(result.retry,{text:'Impossibile inviare la risposta.',value:'Una risposta libera',enabled:true});assert.equal(result.responses.length,3);assert.deepEqual(result.responses[0],result.responses[1]);assert.deepEqual(result.declineState,{label:'Rifiuta',enabled:true,answerDisabled:true,title:'Domanda del modello'});assert.deepEqual(result.responses[2],{requestId:result.responses[0].requestId,interactionId:'declined-question',decision:'deny'});
    assert.equal(result.metrics.overflow,false);assert.ok(result.metrics.card.left>=result.metrics.thread.left-1&&result.metrics.card.right<=result.metrics.thread.right+1);
    for(const key of ['permission','attach','send','enqueue','composer']){const r=result.metrics[key],pane=result.metrics.pane;assert.ok(r.left>=pane.left-1&&r.right<=pane.right+1,key+' exceeds pane width');assert.ok(r.top>=pane.top-1&&r.bottom<=pane.bottom+1,key+' exceeds pane height');}
    for(const key of ['attach','enqueue','send']){const a=result.metrics.permission,b=result.metrics[key];assert.ok(a.right<=b.left+1||b.right<=a.left+1||a.bottom<=b.top+1||b.bottom<=a.top+1,'permissions overlap '+key);}assert.ok(result.metrics.thread.bottom<=result.metrics.composer.top+1);
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-native-interactions.png'),(await win.webContents.capturePage()).toPNG());
    win.setContentSize(1100,720);
  });

  await page(`(() => {
    window.YAAM.renderContent = window.YAAMRenderingFixture.renderContent;
    fixture.searchClosed = pane => { const bar=fixture.field(pane,'chat-search');return bar.hidden||bar.classList.contains('hidden'); };
    fixture.searchKey = (target,key,options={}) => {
      const event=new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options});target.dispatchEvent(event);return event.defaultPrevented;
    };
    fixture.searchRange = match => { const range=document.createRange();range.setStart(match.startContainer,match.startOffset);range.setEnd(match.endContainer,match.endOffset);return range; };
    fixture.searchText = match => fixture.searchRange(match).toString();
    fixture.searchRanges = pane => [...(CSS.highlights.get('YAAM-chat-search')||[])].filter(range=>{
      const node=range.startContainer;return (node.nodeType===Node.ELEMENT_NODE?node:node.parentElement)?.closest('.chat-pane')===pane;
    });
    fixture.openSearch = async (pane,shortcut='ctrl') => {
      await fixture.activatePane(pane);
      const prevented=fixture.searchKey(fixture.field(pane,'chat-input'),'f',shortcut==='meta'?{metaKey:true}:{ctrlKey:true});
      await fixture.until(()=>!fixture.searchClosed(pane)&&document.activeElement===fixture.field(pane,'chat-search-input'));
      return prevented;
    };
    fixture.searchFor = async (pane,query,count) => {
      const input=fixture.field(pane,'chat-search-input');input.value=query;input.dispatchEvent(new Event('input',{bubbles:true}));
      const normalized=text=>text.replace(/\\s+/g,' ').toLocaleLowerCase();
      // The search deliberately debounces text changes; allow a same-count
      // query to finish as well (especially consecutive no-result queries).
      await new Promise(resolve=>setTimeout(resolve,130));
      await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent===count&&fixture.searchRanges(pane).every(range=>normalized(fixture.searchText(range)).includes(normalized(query))));
      return fixture.searchRanges(pane).map(fixture.searchText);
    };
    fixture.closeSearch = async pane => {
      fixture.field(pane,'chat-search-close').click();await fixture.until(()=>fixture.searchClosed(pane));
    };
  })()`);

  await test('long messages fold independently, remain searchable and reset on reopening', async () => {
    const italian = require('../src/i18n/default-translations.json').it.chat_history;
    const result = await page(`(async () => {
      const id = 'message-folds';
      const exact = '🌱'.repeat(1200);
      const longUser = exact + 'Z';
      const answer = 'Inizio risposta. ' + 'Una frase completa. '.repeat(80) + '**termineRicercabile**';
      const messages = [
        { role: 'user', content: exact },
        { role: 'assistant', content: '<<<YAAM_THINK>>>\\n' + exact + '\\n<<<END_YAAM_THINK>>>\\nRisposta breve.' },
        { role: 'user', content: longUser },
        { role: 'assistant', content: answer },
      ];
      await fixture.seedSplitChats([{ id, messages }, { id: 'message-folds-other' }]);
      const pane = fixture.pane(id);
      const rows = [...pane.querySelectorAll('.chat-msg')];
      const folds = () => [...pane.querySelectorAll('.chat-message-fold')];
      const states = () => folds().map(node => node.open);
      const initial = rows.map(row => !!row.querySelector('.chat-message-fold'));
      const closed = states();
      const excerpt = rows[2].querySelector('.chat-message-excerpt').innerText;
      const summary = folds()[0].querySelector('summary');
      const label = summary.innerText;
      summary.click();
      const independent = states();
      const full = rows[2].querySelector('.chat-bubble-text').innerText === longUser;
      const compact = !rows[2].querySelector('.chat-message-excerpt').checkVisibility();
      await fixture.openSearch(pane);
      await fixture.searchFor(pane, 'termineRicercabile', '1 / 1');
      const search = states();
      await fixture.closeSearch(pane);
      const restored = states();
      folds()[1].querySelector('summary').click();
      const formatted = rows[3].querySelector('strong').innerText;
      await fixture.openQueueChat('message-folds-other');
      await fixture.openQueueChat(id);
      const getI18n = YAAM.getI18nSync;
      let localized;
      try {
        YAAM.getI18nSync = () => ({ ...getI18n(), language: 'it',
          translations: { ...getI18n().translations, 'Show more': ${JSON.stringify(italian['Show more'])} } });
        applyI18n(pane);
        localized = folds()[0].querySelector('summary').innerText;
      } finally { YAAM.getI18nSync = getI18n; applyI18n(pane); }
      return { initial, closed, excerpt, label, independent, full, compact, search, restored, formatted,
        reopened: states(), localized, intact: fixture.data.chats[id].messages[3].content === answer };
    })()`);
    assert.deepEqual(result, {
      initial: [false, false, true, true], closed: [false, false],
      excerpt: '🌱'.repeat(600) + '…', label: 'Show more', independent: [true, false],
      full: true, compact: true, search: [true, true], restored: [true, false],
      formatted: 'termineRicercabile', reopened: [false, false], localized: "Mostra dell'altro", intact: true,
    });
  });

  await test('long messages keep a manual expansion through streaming and completion', async () => {
    const result = await page(`(async () => {
      const id = 'message-fold-stream';
      await fixture.seedSplitChats([{ id }]);
      const pane = fixture.pane(id), index = fixture.data.calls.length;
      const fold = () => pane.querySelector('.chat-bubble-assistant .chat-message-fold');
      fixture.enter('Segui la risposta.');
      await fixture.until(() => fixture.data.calls.length === index + 1);
      fixture.emit(index, 'Inizio.');
      await fixture.until(() => pane.querySelector('.chat-bubble-assistant')?.innerText.includes('Inizio.'));
      const short = !fold();
      fixture.emit(index, ' Risposta in corso.'.repeat(100));
      await fixture.until(() => !!fold());
      const collapsed = !fold().open;
      fold().querySelector('summary').click();
      fixture.emit(index, ' Ultimo aggiornamento.');
      await fixture.until(() => fold()?.innerText.includes('Ultimo aggiornamento.'));
      const live = fold().open;
      fixture.finish(index);
      await fixture.until(() => !YAAMChat.active().isRunning);
      return { short, collapsed, live, completed: fold().open };
    })()`);
    assert.deepEqual(result, { short: true, collapsed: true, live: true, completed: true });
  });

  await test('long messages in a subagent chat collapse again when reopened from its parent', async () => {
    const result = await page(`(async () => {
      const id = 'message-fold-parent';
      const input = 'Verifica questa assegnazione. '.repeat(60);
      const output = 'Risultato della verifica. '.repeat(70);
      const child = { id: 'fold-child', title: 'Verifica', titleSource: 'reported', status: 'completed', input, output };
      await fixture.seedSplitChats([{ id, messages: [
        { role: 'user', content: 'Avvia la verifica.' },
        { role: 'assistant', status: 'complete', content: 'Terminata.', subagents: [child] },
      ] }]);
      async function openChild() {
        fixture.pane(id).querySelector('.chat-subagent').click();
        await fixture.until(() => YAAMChat.active()?.chat?.subagentOrigin?.id === child.id);
        return YAAMChat.active().root;
      }
      let pane = await openChild();
      const folds = () => [...pane.querySelectorAll('.chat-message-fold')];
      const initial = folds().map(node => node.open);
      for (const fold of folds()) fold.querySelector('summary').click();
      const complete = pane.querySelector('.chat-bubble-parent .chat-bubble-text').innerText.trim() === input.trim()
        && pane.querySelector('.chat-bubble-assistant .markdown-body').innerText.trim() === output.trim();
      pane.querySelector('.chat-subagent-back').click();
      await fixture.until(() => YAAMChat.active()?.id === id);
      pane = await openChild();
      return { initial, complete, reopened: folds().map(node => node.open) };
    })()`);
    assert.deepEqual(result, { initial: [false, false], complete: true, reopened: [false, false] });
  });

  await test('chat search matches user text, inline Markdown and highlighted code literally without rewriting content',async()=>{
    const source='Delfino **nel** mare.\n\n```java\nString animale = "delfino";\n```';
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'search-literal',messages:[{role:'user',content:'Un DELFINO e il testo a+b [ok].'},{role:'assistant',status:'complete',content:${JSON.stringify(source)}},{role:'assistant',status:'error',content:'',error:{key:'Execution failed.',detail:'ErroreSpecifico nella sessione.'}}]}]);
      const storedContent=()=>{const copy={...fixture.data.chats['search-literal']};delete copy.readingPosition;delete copy.composerState;return JSON.stringify(copy);};
      const pane=fixture.pane('search-literal'),bubble=pane.querySelector('.chat-bubble-assistant'),code=bubble.querySelector('pre code'),firstCodeNode=code.firstChild,htmlBefore=code.innerHTML,storedBefore=storedContent(),savedBefore=fixture.data.saved.length;
      fixture.paneInput(pane,'Bozza che deve restare intatta');const shortcut=await fixture.openSearch(pane);
      const empty={count:fixture.field(pane,'chat-search-count').textContent,previous:fixture.field(pane,'chat-search-prev').disabled,next:fixture.field(pane,'chat-search-next').disabled};
      const toggle=fixture.field(pane,'chat-search-ignore-case');
      if(toggle.getAttribute('aria-pressed')!=='false') throw Error('Expected case-sensitive search');
      await fixture.searchFor(pane,'dElFiNo','Nessun risultato');
      await fixture.searchFor(pane,'Delfino','1 / 1');
      toggle.click();
      if(toggle.getAttribute('aria-pressed')!=='true'||document.activeElement!==fixture.field(pane,'chat-search-input')) throw Error('Ignore case toggle');
      const all=await fixture.searchFor(pane,'dElFiNo','1 / 3');fixture.searchKey(fixture.field(pane,'chat-search-input'),'Enter');await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent==='2 / 3');
      fixture.searchKey(fixture.field(pane,'chat-search-input'),'Enter',{shiftKey:true});await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent==='1 / 3');
      fixture.field(pane,'chat-search-prev').click();await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent==='3 / 3');fixture.field(pane,'chat-search-next').click();await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent==='1 / 3');
      const inline=await fixture.searchFor(pane,'nel mare','1 / 1'),literal=await fixture.searchFor(pane,'a+b [ok]','1 / 1'),codeMatch=await fixture.searchFor(pane,'String animale','1 / 1'),errorMatch=await fixture.searchFor(pane,'ErroreSpecifico','1 / 1');
      await fixture.searchFor(pane,'parola inesistente','Nessun risultato');const none={count:fixture.field(pane,'chat-search-count').textContent,previous:fixture.field(pane,'chat-search-prev').disabled,next:fixture.field(pane,'chat-search-next').disabled};
      await fixture.searchFor(pane,'','0 / 0');const unchanged={sameCode:code===bubble.querySelector('pre code'),sameNode:firstCodeNode===code.firstChild,sameMarkup:htmlBefore===code.innerHTML,wrappers:code.querySelectorAll('mark').length};
      const copies=fixture.data.codesCopied.length;bubble.querySelector('.markdown-code-copy').click();await fixture.until(()=>fixture.data.codesCopied.length===copies+1);await fixture.closeSearch(pane);
      return {shortcut,empty,all,inline,literal,codeMatch,errorMatch,none,unchanged,copied:fixture.data.codesCopied.at(-1),storedSame:storedBefore===storedContent(),saved:fixture.data.saved.slice(savedBefore).map(chat=>chat.id),draft:fixture.field(pane,'chat-input').value,focused:document.activeElement===fixture.field(pane,'chat-input')};
    })()`);
    assert.equal(result.shortcut,true);assert.deepEqual(result.empty,{count:'0 / 0',previous:true,next:true});assert.deepEqual(result.all,['DELFINO','Delfino','delfino']);
    assert.deepEqual(result.inline,['nel mare']);assert.deepEqual(result.literal,['a+b [ok]']);assert.deepEqual(result.codeMatch,['String animale']);assert.deepEqual(result.errorMatch,['ErroreSpecifico']);
    assert.deepEqual(result.none,{count:'Nessun risultato',previous:true,next:true});assert.deepEqual(result.unchanged,{sameCode:true,sameNode:true,sameMarkup:true,wrappers:0});assert.equal(result.copied,'String animale = "delfino";');
    // Searching never saves this chat; other panes may still flush their own pending saves.
    assert.equal(result.storedSame,true);assert.deepEqual(result.saved.filter(id=>id==='search-literal'),[],JSON.stringify(result.saved));assert.equal(result.draft,'Bozza che deve restare intatta');assert.equal(result.focused,true);
  });

  await test('chat search excludes reasoning, tool calls and MCP results in open and closed disclosures', async () => {
    const source = [
      '<<<YAAM_THINK>>>', 'perla nascosta · conchiglia', '<<<END_YAAM_THINK>>>',
      '<<<YAAM_TOOL:mcp__archivio>>>', 'argomento interno · conchiglia', '<<<END_YAAM_TOOL>>>',
      '<<<YAAM_TOOL:Result · mcp__archivio>>>', 'risultato interno', '<<<END_YAAM_TOOL>>>',
      'Una conchiglia nella risposta.',
    ].join('\n');
    const result = await page(`(async () => {
      await fixture.seedSplitChats([{id:'search-folds',messages:[
        {role:'user',content:'Una conchiglia nella domanda.'},
        {role:'assistant',status:'complete',content:${JSON.stringify(source)}}]}]);
      const pane = fixture.pane('search-folds');
      const folds = [...pane.querySelectorAll('details.execution-fold')];
      const states = [];
      for (const open of [false, true]) {
        for (const fold of folds) fold.open = open;
        await fixture.openSearch(pane, open ? 'meta' : 'ctrl');
        for (const term of ['perla nascosta', 'mcp__archivio', 'argomento interno', 'risultato interno']) {
          await fixture.searchFor(pane, term, 'Nessun risultato');
        }
        const hits = await fixture.searchFor(pane, 'conchiglia', '1 / 2');
        await fixture.closeSearch(pane);
        states.push({ hits, open: folds.map(fold => fold.open) });
      }
      return states;
    })()`);
    for (const [i, state] of result.entries()) {
      assert.deepEqual(state.hits, ['conchiglia', 'conchiglia']);
      assert.deepEqual(state.open, Array(4).fill(Boolean(i)));
    }
  });

  await test('chat search counts dense virtual rows in parallel and reveals only the selected remote answer', async () => {
    const metrics = await page(`(async () => {
      const messages = Array.from({length: 320}, (_, i) => ({role: 'user', content: 'Faro numero ' + i}));
      messages[80] = {role:'assistant', content:'<<<YAAM_TOOL:Skill>>>\\nFaro SoloSkill\\n<<<END_YAAM_TOOL>>>\\nFaro e **Lam**pada.'};
      messages[160].content = 'Z '.repeat(600000) + 'Faro';
      messages[190].content += ' faro';
      await fixture.seedSplitChats([{id:'search-virtual', messages}]);
      const pane = fixture.pane('search-virtual');
      const input = fixture.field(pane,'chat-search-input'), count = fixture.field(pane,'chat-search-count');
      const thread = fixture.field(pane,'chat-thread'), toggle = fixture.field(pane,'chat-search-ignore-case');
      const query = value => { input.value = value; input.dispatchEvent(new Event('input',{bubbles:true})); };
      const currentHit = () => [...CSS.highlights.get('YAAM-chat-search-current')].map(fixture.searchText)[0];
      const deferred = () => thread.querySelectorAll('.is-deferred').length;
      const workers = new Set(), original = Worker.prototype.postMessage;
      let replaceRunningQuery = false, replaced = false;
      Worker.prototype.postMessage = function(...args) {
        workers.add(this);
        if (replaceRunningQuery && !replaced) { replaced = true; queueMicrotask(() => query('Lampada')); }
        return original.apply(this,args);
      };
      try {
        await fixture.openSearch(pane);
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 10);
        const start = performance.now();
        try {
          query('Faro');
          await fixture.until(() => count.textContent === '1 / 320' && currentHit() === 'Faro');
        } finally { clearInterval(timer); }
        const elapsed = Math.round(performance.now()-start), compact = deferred(), parallelWorkers = workers.size;
        toggle.click();
        await fixture.until(() => count.textContent === '1 / 321');
        fixture.field(pane,'chat-search-prev').click();
        await fixture.until(() => count.textContent === '321 / 321' && currentHit() === 'Faro'
          && thread.lastElementChild.contains([...CSS.highlights.get('YAAM-chat-search-current')][0]?.startContainer));
        await fixture.searchFor(pane,'SoloSkill','Nessun risultato');
        // Change the query after the first actual batch was sent to a worker.
        replaceRunningQuery = true;
        query('Z');
        await fixture.until(() => replaced && count.textContent === '1 / 1' && currentHit() === 'Lampada');
        query('Z');
        await fixture.until(() => count.textContent === '1 / 600000' && currentHit() === 'Z');
        fixture.field(pane,'chat-search-prev').click();
        await fixture.until(() => count.textContent === '600000 / 600000' && currentHit() === 'Z');
        const endOffset = [...CSS.highlights.get('YAAM-chat-search-current')][0].endOffset;
        const highlights = CSS.highlights.get('YAAM-chat-search').size;
        await fixture.closeSearch(pane);
        await fixture.openSearch(pane);
        const reopened = toggle.getAttribute('aria-pressed');
        await fixture.closeSearch(pane);
        return {ticks, elapsed, compact, endOffset, highlights, reopened, parallelWorkers, cores:navigator.hardwareConcurrency};
      } finally { Worker.prototype.postMessage = original; }
    })()`);
    assert.ok(metrics.ticks > 0 && metrics.compact > 260, JSON.stringify(metrics));
    assert.equal(metrics.parallelWorkers, metrics.cores > 1 ? 2 : 1);
    assert.equal(metrics.endOffset, 1199999);
    assert.ok(metrics.highlights < 520);
    assert.equal(metrics.reopened, 'false');
    console.log('Virtual chat search', metrics);
  });

  await test('chat search projects raw legacy error text onto the visible answer', async () => {
    const content = 'Diagnostica iniziale\nBDNF:TOOL:Shell\nSoloNelLog\nBDNF:/TOOL\nRisposta storica';
    const hits = await page(`(async () => {
      await fixture.seedSplitChats([{id:'search-error',messages:[
        {role:'assistant',status:'error',content:${JSON.stringify(content)},error:{key:'Execution failed.'}}]}]);
      const pane = fixture.pane('search-error');
      await fixture.openSearch(pane);
      await fixture.searchFor(pane, 'SoloNelLog', 'Nessun risultato');
      const hits = await fixture.searchFor(pane, 'Risposta storica', '1 / 1');
      await fixture.closeSearch(pane);
      return hits;
    })()`);
    assert.deepEqual(hits, ['Risposta storica']);
  });

  await test('search scopes counts to each pane and excludes history, drafts, preview documents and action labels',async()=>{
    const code='Risultato locale.\n\n```java\nint totale = 1;\n```';
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'search-scope-a',messages:[{role:'user',content:'Una cometa solo qui'},{role:'assistant',status:'complete',content:${JSON.stringify(code)}}]},{id:'search-scope-b',messages:[{role:'user',content:'Un albatros solo qui'}]},{id:'search-history-only',title:'ZaffiroCronologia'}]);
      const a=fixture.pane('search-scope-a'),b=await fixture.splitChat('search-scope-b',a,'right');fixture.paneInput(a,'BozzaEsclusiva da non cercare');
      const iframe=document.createElement('iframe');iframe.srcdoc='<p>SegretoAnteprima</p>';a.querySelector('.chat-bubble-assistant').append(iframe);
      await fixture.openSearch(a);await fixture.searchFor(a,'cometa','1 / 1');await fixture.openSearch(b,'meta');await fixture.searchFor(b,'albatros','1 / 1');
      const independent={a:fixture.field(a,'chat-search-count').textContent,b:fixture.field(b,'chat-search-count').textContent,aQuery:fixture.field(a,'chat-search-input').value,bQuery:fixture.field(b,'chat-search-input').value,globalRanges:CSS.highlights.get('YAAM-chat-search').size};
      await fixture.activatePane(a);await fixture.openSearch(a);const excluded=[];
      for(const query of ['albatros','BozzaEsclusiva','ZaffiroCronologia','SegretoAnteprima','Copia codice']){await fixture.searchFor(a,query,'Nessun risultato');excluded.push(fixture.field(a,'chat-search-count').textContent);}
      const bStill={query:fixture.field(b,'chat-search-input').value,count:fixture.field(b,'chat-search-count').textContent,ranges:fixture.searchRanges(b).map(fixture.searchText)};
      await fixture.searchFor(a,'cometa','1 / 1');b.querySelector('.chat-pane-close').click();await fixture.settle();const parked={closed:fixture.searchClosed(b),bRanges:fixture.searchRanges(b).length,aRanges:fixture.searchRanges(a).length};
      await fixture.splitChat('search-scope-b',a,'right');const reopenedClosed=fixture.searchClosed(b);await fixture.openSearch(b,'meta');await fixture.searchFor(b,'albatros','1 / 1');await fixture.closeSearch(b);await fixture.closeSearch(a);
      return {independent,excluded,bStill,parked,reopenedClosed,draft:fixture.field(a,'chat-input').value};
    })()`);
    assert.deepEqual(result.independent,{a:'1 / 1',b:'1 / 1',aQuery:'cometa',bQuery:'albatros',globalRanges:2});assert.deepEqual(result.excluded,Array(5).fill('Nessun risultato'));
    assert.deepEqual(result.bStill,{query:'albatros',count:'1 / 1',ranges:['albatros']});assert.deepEqual(result.parked,{closed:true,bRanges:0,aRanges:1});assert.equal(result.reopenedClosed,true);assert.equal(result.draft,'BozzaEsclusiva da non cercare');
  });

  await test('find shortcuts respect modal and non-chat views, and Escape returns focus without changing the prompt',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'search-shortcuts',messages:[{role:'user',content:'Un testo ricercabile'}]}]);const pane=fixture.pane('search-shortcuts'),bar=fixture.field(pane,'chat-search'),prompt=fixture.field(pane,'chat-input');fixture.paneInput(pane,'Bozza mantenuta');
      const meta=await fixture.openSearch(pane,'meta');await fixture.searchFor(pane,'testo','1 / 1');const escaped=fixture.searchKey(fixture.field(pane,'chat-search-input'),'Escape');await fixture.until(()=>fixture.searchClosed(pane));const escapeFocus=document.activeElement===prompt;
      const modal=document.getElementById('chat-rename-dialog');modal.showModal();const modalKey=fixture.searchKey(document.getElementById('chat-rename-input'),'f',{ctrlKey:true});await fixture.settle();const modalClosed=fixture.searchClosed(pane);modal.close();await fixture.settle();
      const view=document.getElementById('chat-view'),workflow=document.getElementById('workflow-view');view.classList.add('hidden');workflow.classList.remove('hidden');const outside=fixture.searchKey(document.body,'f',{ctrlKey:true});await fixture.settle();const outsideClosed=fixture.searchClosed(pane);workflow.classList.add('hidden');view.classList.remove('hidden');
      const modified=fixture.searchKey(prompt,'f',{ctrlKey:true,shiftKey:true}),alt=fixture.searchKey(prompt,'f',{ctrlKey:true,altKey:true});await fixture.settle();
      const ctrl=await fixture.openSearch(pane);await fixture.closeSearch(pane);
      return {meta,escaped,escapeFocus,modalKey,modalClosed,outside,outsideClosed,modified,alt,ctrl,draft:prompt.value};
    })()`);
    assert.deepEqual(result,{meta:true,escaped:true,escapeFocus:true,modalKey:false,modalClosed:true,outside:false,outsideClosed:true,modified:false,alt:false,ctrl:true,draft:'Bozza mantenuta'});
  });

  await test('active search updates after streamed Markdown, final rendering and message deletion',async()=>{
    const result=await page(`(async()=>{
      await fixture.seedSplitChats([{id:'search-live',messages:[{role:'user',content:'Osserviamo il cielo'}]}]);const pane=fixture.pane('search-live'),start=fixture.data.calls.length;
      fixture.paneInput(pane,'Continua la descrizione',true);await fixture.until(()=>fixture.data.calls.length===start+1);await fixture.openSearch(pane);await fixture.searchFor(pane,'cometa','Nessun risultato');
      fixture.emit(start,'Una **cometa** blu.');await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent==='1 / 1');const first=fixture.searchRanges(pane).map(fixture.searchText);
      fixture.emit(start,'\\n\\nUna seconda cometa.');await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent==='1 / 2');const second=fixture.searchRanges(pane).map(fixture.searchText);
      fixture.finish(start);await fixture.until(()=>!fixture.field(pane,'chat-send').classList.contains('is-stop')&&fixture.field(pane,'chat-search-count').textContent==='1 / 2');
      fixture.paneInput(pane,'Cometa presente solo nella bozza');const assistant=pane.querySelector('.chat-msg--assistant');const removed=await window.YAAMChat.deleteMessage(assistant);await fixture.until(()=>fixture.field(pane,'chat-search-count').textContent==='Nessun risultato');
      const after={count:fixture.field(pane,'chat-search-count').textContent,ranges:fixture.searchRanges(pane).length,query:fixture.field(pane,'chat-search-input').value,draft:fixture.field(pane,'chat-input').value};await fixture.closeSearch(pane);
      return {first,second,removed,after,calls:fixture.data.calls.length-start,savedUsers:fixture.data.chats['search-live'].messages.map(message=>message.role)};
    })()`);
    assert.deepEqual(result.first,['cometa']);assert.deepEqual(result.second,['cometa','cometa']);assert.deepEqual(result.removed,{ok:true});
    assert.deepEqual(result.after,{count:'Nessun risultato',ranges:0,query:'cometa',draft:'Cometa presente solo nella bozza'});assert.equal(result.calls,1);assert.deepEqual(result.savedUsers,['user','user']);
  });

  await test('find navigation reaches offscreen messages and its controls fit a 320-pixel split pane',async()=>{
    win.setContentSize(1000,600);
    const result=await page(`(async()=>{
      const messages=Array.from({length:18},(_,index)=>({role:index%2?'assistant':'user',status:'complete',content:(index===0||index===16?'Tartaruga da ritrovare. ':'')+'Riga '+index+' '+('Testo della conversazione da scorrere. '.repeat(12))}));
      await fixture.seedSplitChats([{id:'search-narrow-a',messages},{id:'search-narrow-b'},{id:'search-narrow-c',messages}]);const a=fixture.pane('search-narrow-a'),b=await fixture.splitChat('search-narrow-b',a,'right');b.scrollIntoView({block:'center',inline:'center'});await fixture.settle();const c=await fixture.splitChat('search-narrow-c',b,'bottom');
      await fixture.openSearch(c);await fixture.searchFor(c,'Tartaruga','1 / 2');const thread=fixture.field(c,'chat-thread'),before=thread.scrollTop;
      fixture.field(c,'chat-search-next').click();await fixture.until(()=>fixture.field(c,'chat-search-count').textContent==='2 / 2'&&thread.scrollTop>before+100);
      const current=[...(CSS.highlights.get('YAAM-chat-search-current')||[])].find(range=>{const node=range.startContainer;return (node.nodeType===1?node:node.parentElement)?.closest('.chat-pane')===c;});
      const workspace=document.getElementById('chat-view'),viewport=workspace.getBoundingClientRect();
      const metrics={viewport:{left:Math.max(0,viewport.left),top:Math.max(0,viewport.top),right:Math.min(innerWidth,viewport.left+workspace.clientWidth),bottom:Math.min(innerHeight,viewport.top+workspace.clientHeight)},pane:fixture.rect(c),thread:fixture.rect(thread),bar:fixture.rect(fixture.field(c,'chat-search')),input:fixture.rect(fixture.field(c,'chat-search-input')),previous:fixture.rect(fixture.field(c,'chat-search-prev')),next:fixture.rect(fixture.field(c,'chat-search-next')),close:fixture.rect(fixture.field(c,'chat-search-close')),composer:fixture.rect(c.querySelector('.chat-composer')),current:current?fixture.rect({getBoundingClientRect:()=>fixture.searchRange(current).getBoundingClientRect()}):null,before,after:thread.scrollTop};
      const toggle=fixture.field(c,'chat-search-ignore-case');
      metrics.toggle=fixture.rect(toggle);
      metrics.mask=getComputedStyle(toggle.firstElementChild).maskImage;
      metrics.historyMask=getComputedStyle(document.querySelector('#chat-history-search-ignore-case span')).maskImage;
      metrics.count=fixture.rect(fixture.field(c,'chat-search-count'));
      fixture.searchNarrowPane=c;return metrics;
    })()`);
    assert.ok(result.pane.width>=319&&result.pane.width<400);assert.ok(result.after>result.before+100);assert.ok(result.current&&result.current.bottom>result.thread.top&&result.current.top<result.thread.bottom);
    for(const key of ['bar','input','previous','next','close']){const rect=result[key];assert.ok(rect.left>=result.pane.left-1&&rect.right<=result.pane.right+1,key+' exceeds pane width');assert.ok(rect.top>=result.pane.top-1&&rect.bottom<=result.pane.bottom+1,key+' exceeds pane height');}
    assert.ok(result.input.right<=result.previous.left+1&&result.previous.right<=result.next.left+1&&result.next.right<=result.close.left+1);assert.ok(result.bar.bottom<=result.thread.top+1&&result.thread.bottom<=result.composer.top+1);
    for(const key of ['current','bar']){const rect=result[key],viewport=result.viewport;assert.ok(rect.left>=viewport.left-1&&rect.right<=viewport.right+1&&rect.top>=viewport.top-1&&rect.bottom<=viewport.bottom+1,key+' is outside the visible workspace: '+JSON.stringify({rect,viewport}));}
    assert.match(result.mask, /lowercase\.png/); assert.equal(result.mask,result.historyMask);
    assert.ok(result.toggle.left>result.input.left && result.toggle.right<=result.input.right && result.toggle.right<result.count.left);
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-search-narrow.png'),(await win.webContents.capturePage()).toPNG());
    await page(`(async()=>{await fixture.closeSearch(fixture.searchNarrowPane);while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}})()`);
    win.setContentSize(1100,720);
  });

  await test('find navigation keeps the selected match as the reading place when a restore frame runs before the scroll event',async()=>{
    const result=await page(`(async()=>{
      const messages=Array.from({length:18},(_,index)=>({role:index%2?'assistant':'user',status:'complete',content:(index===0||index===16?'Airone da ritrovare. ':'')+'Riga '+index+' '+('Testo della conversazione da scorrere. '.repeat(12))}));
      await fixture.seedSplitChats([{id:'search-reading',messages}]);const pane=fixture.pane('search-reading'),thread=fixture.field(pane,'chat-thread');
      await fixture.openSearch(pane);await fixture.searchFor(pane,'Airone','1 / 2');await fixture.settle();const before=thread.scrollTop;
      // Chromium can dispatch a scroll event after the next animation frame. Hold it
      // back while a transcript mutation leaves a reading restore frame pending.
      const held=[],hold=event=>{if(event.target===thread){event.stopImmediatePropagation();held.push(event.type);}};
      let moved,framed;document.addEventListener('scroll',hold,true);
      try {
        thread.append(document.createComment('pending restore'));thread.lastChild.remove();await Promise.resolve();
        fixture.searchKey(fixture.field(pane,'chat-search-input'),'Enter');moved=thread.scrollTop;await fixture.settle();framed=thread.scrollTop;
      } finally {document.removeEventListener('scroll',hold,true);}
      thread.dispatchEvent(new Event('scroll'));await new Promise(resolve=>setTimeout(resolve,300));await fixture.settle();
      const match=[...(CSS.highlights.get('YAAM-chat-search-current')||[])].find(range=>{const node=range.startContainer;return (node.nodeType===1?node:node.parentElement)?.closest('.chat-pane')===pane;});
      const inView=()=>{if(!match)return false;const hit=fixture.searchRange(match).getBoundingClientRect(),box=thread.getBoundingClientRect();return hit.height>0&&hit.bottom>box.top&&hit.top<box.bottom;};
      const count=fixture.field(pane,'chat-search-count').textContent,searching=inView();
      await fixture.closeSearch(pane);await new Promise(resolve=>setTimeout(resolve,300));await fixture.readingFlush();
      const stored=fixture.data.chats['search-reading'].readingPosition;
      return {before,moved,framed,held:held.length,count,searching,closed:inView(),stored:{scrollTop:stored?.scrollTop,atBottom:stored?.atBottom}};
    })()`);
    assert.equal(result.count,'2 / 2');assert.ok(result.moved>result.before+100,JSON.stringify(result));
    assert.ok(Math.abs(result.framed-result.moved)<2,JSON.stringify(result));assert.equal(result.searching,true);assert.equal(result.closed,true);
    assert.equal(result.stored.atBottom,false);assert.ok(result.stored.scrollTop>result.before+100,JSON.stringify(result));
  });

  await page(`(() => {
    delete window.YAAM.renderContent;
    fixture.composerPane = id => document.querySelector('#chat-view .chat-pane[data-chat-pane-id="'+id+'"]');
    fixture.composerSnapshot = pane => ({text:fixture.field(pane,'chat-input').value,quotes:fixture.quotes(pane),
      attachments:[...pane.querySelectorAll('.chat-chip-name')].map(node=>node.textContent),kb:[...pane.querySelectorAll('.chat-kb-item-name')].map(node=>node.textContent),
      selection:window.YAAMChat.forElement(fixture.field(pane,'chat-input')).selection,queue:[...pane.querySelectorAll('.chat-queue-text')].map(node=>node.textContent),
      paused:fixture.field(pane,'chat-queue-pause').getAttribute('aria-pressed')==='true',editing:!fixture.field(pane,'chat-queue-edit').classList.contains('hidden')});
    fixture.composerSettings = async (pane,provider,model,effort,permissionMode='ask') => {
      await fixture.activatePane(pane);const button=fixture.field(pane,'chat-provider-button');if(button.getAttribute('aria-expanded')!=='true')button.click();
      [...pane.querySelectorAll('.chat-provider-option')].find(node=>node.textContent==={openai:'OpenAI',claude:'Claude',grok:'Grok'}[provider]).click();
      await fixture.until(()=>!fixture.field(pane,'chat-model').disabled&&window.YAAMChat.forElement(button).selection.provider===provider);
      const select=fixture.field(pane,'chat-model');select.value=model;select.dispatchEvent(new Event('change',{bubbles:true}));
      const slider=fixture.field(pane,'chat-effort');slider.value=String(fixture.catalogs[provider].models.find(item=>item.id===model).efforts.indexOf(effort));slider.dispatchEvent(new Event('input',{bubbles:true}));
      const native=ChatPermissions.decode(provider,permissionMode),permissionButton=fixture.field(pane,'chat-permission-button');
      if(permissionButton.getAttribute('aria-expanded')!=='true')permissionButton.click();
      for(const axis of ['mode','sandbox','reviewer'])if(native[axis]!==undefined)fixture.field(pane,'chat-permission-'+axis).value=native[axis];
      fixture.field(pane,'chat-permission-mode').dispatchEvent(new Event('change',{bubbles:true}));
      fixture.field(pane,'chat-permission-close').click();await fixture.settle();
    };
    fixture.composerJson = id => JSON.parse(JSON.stringify(fixture.data.chats[id]));
    fixture.restoreComposerJson = async (stored,id) => {
      const restored=JSON.parse(JSON.stringify(stored));restored.id=id;restored.title=id;fixture.data.chats[id]=restored;window.YAAMChat.show();
      await fixture.until(()=>document.querySelector('#chat-history-list [data-chat-id="'+id+'"] .chat-history-open'));
      await fixture.openQueueChat(id);return fixture.composerPane(id);
    };
  })()`);

  await test('a cleared draft stays in history until the last quote and knowledge link are removed',async()=>{
    const result = await page(`(async()=>{
      const kb = fixture.data.kb;
      try {
        fixture.click('#chat-new'); await fixture.settle();
        const pane = YAAMChat.active(), id = pane.id;
        const listed = () => Boolean(document.querySelector('.chat-history-item[data-chat-id="' + id + '"]'));
        fixture.input('Testo'); pane.composeQuote('Citazione');
        fixture.data.kb = [{kind:'file', name:'Appunti.md', path:'Appunti.md'}];
        fixture.click('#chat-kb-add');
        await fixture.until(() => document.querySelector('#chat-kb-list .chat-kb-remove') && listed());
        fixture.input('');
        await pane.flushPendingState();
        const both = listed();
        pane.root.querySelector('.chat-composer-quote-remove').click();
        await pane.flushPendingState();
        const linkOnly = listed();
        fixture.click('#chat-kb-list .chat-kb-remove');
        await fixture.until(() => !listed());
        return {both, linkOnly, missing: !fixture.data.chats[id], samePane: pane === YAAMChat.active()};
      } finally { fixture.data.kb = kb; }
    })()`);
    assert.deepEqual(result, {both:true, linkOnly:true, missing:true, samePane:true});
  });

  await test('typing in a new chat saves a draft-only history entry that restores after switching chats and JSON recovery',async()=>{
    const result=await page(`(async()=>{
      while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}
      const originalFiles=window.YAAM.chooseChatFiles,originalKb=fixture.data.kb;
      try {
        fixture.click('#chat-new');await fixture.settle();const pane=document.getElementById('chat-input').closest('.chat-pane'),id=pane.dataset.chatPaneId;
        await fixture.composerSettings(pane,'claude','claude-b','max','ask');
        fixture.paneInput(pane,'Bozza A: caffè ☕');window.YAAMChat.forElement(fixture.field(pane,'chat-input')).composeQuote('Citazione A immutabile');
        window.YAAM.chooseChatFiles=async()=>[{name:'Allegato 0.txt',path:'/offline/allegato-0.txt'}];fixture.field(pane,'chat-attach').click();
        fixture.data.kb=[{kind:'file',name:'Memoria 0.md',path:'memoria-0.md'}];fixture.field(pane,'chat-kb-add').click();
        await fixture.settle();await window.YAAMChat.flushPendingState();
        const stored=fixture.composerJson(id);const expected=fixture.composerSnapshot(pane);
        await fixture.openMentionChat('composer-switch-target');
        const switched={draft:document.getElementById('chat-input').value,history:Boolean(document.querySelector('#chat-history-list [data-chat-id="'+id+'"]'))};
        await fixture.openQueueChat(id);const returned=fixture.composerSnapshot(fixture.composerPane(id));
        const restoredPane=await fixture.restoreComposerJson(stored,'composer-draft-restored');
        return {saved:Boolean(fixture.data.chats[id]),history:Boolean(document.querySelector('#chat-history-list [data-chat-id="'+id+'"]')),
          draftOnly:fixture.data.chats[id]?.draftOnly,title:fixture.data.chats[id]?.title,expected,returned,switched,
          restored:fixture.composerSnapshot(restoredPane),calls:fixture.data.composerStateCalls.filter(item=>item.id===id)};
      } finally {window.YAAM.chooseChatFiles=originalFiles;fixture.data.kb=originalKb;}
    })()`);
    assert.equal(result.saved,true);assert.equal(result.history,true);assert.equal(result.draftOnly,true);
    assert.equal(result.title,'Bozza A: caffè ☕');assert.equal(result.switched.draft,'');assert.equal(result.switched.history,true);
    assert.deepEqual(result.returned,result.expected);assert.deepEqual(result.restored,result.expected);
    assert.equal(result.expected.text,'Bozza A: caffè ☕');assert.deepEqual(result.expected.attachments,['Allegato 0.txt']);
    assert.deepEqual(result.expected.kb,['Memoria 0.md']);assert.equal(result.expected.quotes.length,1);
    assert.equal(result.expected.selection.provider,'claude');assert.equal(result.expected.selection.model,'claude-b');
    assert.equal(result.expected.selection.effort,'max');
    assert.ok(result.calls.length>=1);
  });

  await test('composer drafts restore text, quotes, files, KB and model settings independently from JSON on existing chats',async()=>{
    win.setContentSize(1600,900);
    try {
      const result=await page(`(async()=>{
        while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}
        const calls=fixture.data.calls.length,originalFiles=window.YAAM.chooseChatFiles,originalKb=fixture.data.kb;
        const definitions=[{text:'Bozza A: caffè ☕\\nSeconda riga.',quote:'Citazione A immutabile',provider:'claude',model:'claude-b',effort:'max',permissionMode:'ask'},
          {text:'Bozza B da conservare',quote:'Citazione B indipendente',provider:'grok',model:'grok-a',effort:'high',permissionMode:'auto'}],created=[];
        try {
          for(const [index,definition] of definitions.entries()){
            fixture.click('#chat-new');await fixture.settle();const pane=document.getElementById('chat-input').closest('.chat-pane'),id=pane.dataset.chatPaneId;
            fixture.data.chats[id]={id,title:id,provider:'claude',model:'claude-a',effort:'medium',permissionMode:'ask',kb:[],messages:[{role:'user',content:'Already sent '+index}]};
            window.YAAMChat.show();await fixture.until(()=>document.querySelector('#chat-history-list [data-chat-id="'+id+'"] .chat-history-open'));
            await fixture.openQueueChat(id);
            await fixture.composerSettings(pane,definition.provider,definition.model,definition.effort,definition.permissionMode);
            fixture.paneInput(pane,definition.text);window.YAAMChat.forElement(fixture.field(pane,'chat-input')).composeQuote(definition.quote);
            window.YAAM.chooseChatFiles=async()=>[{name:'Allegato '+index+'.txt',path:'/offline/allegato-'+index+'.txt'}];fixture.field(pane,'chat-attach').click();
            fixture.data.kb=[{kind:'file',name:'Memoria '+index+'.md',path:'memoria-'+index+'.md'}];fixture.field(pane,'chat-kb-add').click();
            await fixture.until(()=>fixture.data.chats[id]?.composerState?.draft.text===definition.text&&fixture.data.chats[id].composerState.draft.attachments.length===1&&fixture.data.chats[id].composerState.draft.kb.length===1);
            created.push({id,pane,expected:fixture.composerSnapshot(pane)});
          }
          await window.YAAMChat.flushPendingState();const stored=created.map(item=>fixture.composerJson(item.id));
          const first=await fixture.restoreComposerJson(stored[0],'composer-restored-a'),second=await fixture.restoreComposerJson(stored[1],'composer-restored-b');
          await fixture.splitChat('composer-restored-a',second,'right');const restored=[fixture.composerSnapshot(first),fixture.composerSnapshot(second)];
          fixture.paneInput(first,'');for(const node of [...first.querySelectorAll('.chat-composer-quote-remove,.chat-attachment-remove,.chat-kb-remove')])node.click();
          await window.YAAMChat.flushPendingState();const cleared=fixture.composerJson('composer-restored-a'),unchanged=fixture.composerJson('composer-restored-b').composerState.draft;
          while(fixture.panes().length>1){fixture.panes().at(-1).querySelector('.chat-pane-close').click();await fixture.settle();}
          const empty=await fixture.restoreComposerJson(cleared,'composer-cleared-from-json');
          return {definitions:definitions.map(item=>({...item,permissionMode:ChatPermissions.decode(item.provider,item.permissionMode).value})),expected:created.map(item=>item.expected),stored,restored,newControllers:first!==created[0].pane&&second!==created[1].pane,
            cleared:cleared.composerState.draft,unchanged,empty:fixture.composerSnapshot(empty),calls:fixture.data.calls.length-calls};
        } finally {window.YAAM.chooseChatFiles=originalFiles;fixture.data.kb=originalKb;}
      })()`);
      assert.equal(result.calls,0);assert.equal(result.newControllers,true);assert.deepEqual(result.restored,result.expected,'empty queues keep Resume hidden after JSON recovery');
      for(const [index,chat] of result.stored.entries()){
        assert.equal(chat.messages.some(item=>item.role==='user'),true);assert.equal(chat.draftOnly,undefined);assert.equal(chat.composerState.version,1);
        const draft=chat.composerState.draft,definition=result.definitions[index];assert.equal(draft.text,definition.text);assert.deepEqual(draft.quotes,[definition.quote]);
        assert.deepEqual([draft.provider,draft.model,draft.effort,draft.permissionMode],[definition.provider,definition.model,definition.effort,definition.permissionMode]);
        assert.equal(draft.attachments[0].path,'/offline/allegato-'+index+'.txt');assert.equal(draft.kb[0].path,'memoria-'+index+'.md');
      }
      assert.equal(result.cleared.text,'');for(const key of ['quotes','attachments','kb'])assert.deepEqual(result.cleared[key],[]);
      assert.equal(result.empty.text,'');for(const key of ['quotes','attachments','kb','queue'])assert.deepEqual(result.empty[key],[]);assert.deepEqual(result.unchanged,result.stored[1].composerState.draft);
    } finally {win.setContentSize(1100,720);}
  });

  await test('JSON recovery keeps an unfinished queue edit and its previous draft, pauses pending turns, and persists cancel, remove and force-send',async()=>{
    const result=await page(`(async()=>{
      const defaults={provider:'claude',model:'claude-a',effort:'medium',permissionMode:'ask',attachments:[],kb:[]};
      const pending=['ACTIVE_NOT_TO_REQUEUE','FIRST_PENDING','SECOND_PENDING','THIRD_TO_REMOVE'].map((text,index)=>({...defaults,id:text,text,sentAt:new Date(1790000000000+index*1000).toISOString()}));
      Object.assign(pending[2],{provider:'grok',model:'grok-a',effort:'high',permissionMode:'grok:bypassPermissions:off'});
      await fixture.openMentionChat('composer-queue-source',{composerState:{version:1,draft:{...defaults,text:'',quotes:[]},queue:{paused:true,pending}}});
      const pane=fixture.composerPane('composer-queue-source'),start=fixture.data.calls.length;
      fixture.click('#chat-queue-pause');await fixture.until(()=>fixture.data.calls.length===start+1);
      fixture.input('ORIGINAL_UNSENT_DRAFT');window.YAAMChat.forElement(fixture.field(pane,'chat-input')).composeQuote('ORIGINAL_UNSENT_QUOTE');const original=fixture.composerSnapshot(pane);
      fixture.queueAction('SECOND_PENDING','edit');await fixture.until(()=>fixture.field(pane,'chat-model').value==='grok-a');fixture.input('SECOND_EDIT_NOT_YET_SAVED');window.YAAMChat.forElement(fixture.field(pane,'chat-input')).composeQuote('EDIT_QUOTE');
      await window.YAAMChat.flushPendingState({closing:true});fixture.finish(start,'Active response ended during closing');
      await fixture.until(()=>!window.YAAMChat.forElement(fixture.field(pane,'chat-input')).isRunning);await window.YAAMChat.flushPendingState({closing:true});
      const stored=fixture.composerJson('composer-queue-source');window.YAAMChat.cancelPendingClose();
      const fresh=await fixture.restoreComposerJson(stored,'composer-queue-from-json'),recovered=fixture.composerSnapshot(fresh),callsBefore=fixture.data.calls.length;
      await new Promise(resolve=>setTimeout(resolve,250));const noAutoSend=fixture.data.calls.length===callsBefore;
      fixture.field(fresh,'chat-queue-edit-cancel').click();await fixture.until(()=>!fixture.field(fresh,'chat-model').disabled);const canceled=fixture.composerSnapshot(fresh);
      fixture.queueAction('THIRD_TO_REMOVE','delete');await window.YAAMChat.flushPendingState();const afterDelete=fixture.composerJson('composer-queue-from-json');
      fixture.queueAction('SECOND_PENDING','send');await fixture.until(()=>fixture.data.calls.length===callsBefore+1);const forced=fixture.data.calls.at(-1);
      fixture.finish(callsBefore,'Second completed first');await fixture.until(()=>fixture.data.calls.length===callsBefore+2);const next=fixture.data.calls.at(-1);
      fixture.finish(callsBefore+1,'First completed next');await fixture.until(()=>!fixture.field(fresh,'chat-send').classList.contains('is-stop'));await window.YAAMChat.flushPendingState();
      const completed=fixture.composerJson('composer-queue-from-json'),after=await fixture.restoreComposerJson(completed,'composer-queue-drained-json');
      return {original,stored,recovered,noAutoSend,canceled,afterDelete,forced,next,completed,restoredAfterDrain:fixture.composerSnapshot(after),callsAfterDrain:fixture.data.calls.length-callsBefore};
    })()`);
    assert.equal(result.stored.composerState.queue.paused,true);assert.deepEqual(result.stored.composerState.queue.pending.map(item=>item.text),['FIRST_PENDING','THIRD_TO_REMOVE']);
    for (const queued of [...result.stored.composerState.queue.pending, result.stored.composerState.edit.entry].filter(row => row.text !== 'THIRD_TO_REMOVE')) {
      assert.ok(Number.isFinite(Date.parse(queued.sentAt)));
      assert.equal(result.completed.messages.find(message => message.role === 'user' && message.queueEntryId === queued.id).sentAt, queued.sentAt);
    }
    assert.equal(result.stored.composerState.edit.entry.text,'SECOND_PENDING');assert.equal(result.stored.composerState.edit.index,1);assert.equal(result.stored.composerState.edit.draft.text,'ORIGINAL_UNSENT_DRAFT');
    assert.equal(result.recovered.text,'SECOND_EDIT_NOT_YET_SAVED');assert.deepEqual(result.recovered.quotes,['"EDIT_QUOTE"']);assert.equal(result.recovered.editing,true);assert.equal(result.recovered.paused,true);assert.equal(result.noAutoSend,true);
    assert.equal(result.canceled.text,result.original.text);assert.deepEqual(result.canceled.quotes,result.original.quotes);assert.deepEqual(result.canceled.queue,['FIRST_PENDING','SECOND_PENDING','THIRD_TO_REMOVE']);assert.equal(result.canceled.editing,false);
    assert.deepEqual(result.afterDelete.composerState.queue.pending.map(item=>item.text),['FIRST_PENDING','SECOND_PENDING']);assert.equal(result.afterDelete.composerState.edit,undefined);
    assert.deepEqual([result.forced.conversationId,result.forced.provider,result.forced.model,result.forced.effort,result.forced.permissionMode],['composer-queue-from-json','grok','grok-a','high','grok:bypassPermissions:off']);
    assert.match(result.forced.prompt,/SECOND_PENDING/);assert.doesNotMatch(result.forced.prompt,/FIRST_PENDING|THIRD_TO_REMOVE|ORIGINAL_UNSENT|SECOND_EDIT_NOT_YET_SAVED|EDIT_QUOTE/);
    assert.match(result.next.prompt,/FIRST_PENDING/);assert.match(result.next.prompt,/Second completed first/);assert.equal(result.next.conversationId,'composer-queue-from-json');assert.equal(result.next.provider,'claude');
    assert.equal(result.completed.messages.filter(item=>item.role==='user'&&item.content==='ACTIVE_NOT_TO_REQUEUE').length,1);assert.deepEqual(result.completed.composerState.queue.pending,[]);assert.deepEqual(result.restoredAfterDrain.queue,[]);assert.equal(result.callsAfterDrain,2);
  });

  await test('recovered queues require Resume and exclude already dispatched entries from history and provider context',async()=>{
    const result=await page(`(async()=>{
      const entry=(id,text)=>({id,text,attachments:[],kb:[],provider:'openai',model:'gpt-b',effort:'xhigh',permissionMode:'ask'});
      const previousDraft={text:'DRAFT_NOT_IN_CONTEXT',quotes:[],attachments:[],kb:[],provider:'claude',model:'claude-a',effort:'medium',permissionMode:'ask'};
      const composerState={version:1,draft:{...previousDraft,text:'ALREADY_SENT_EDIT'},queue:{paused:false,pending:[entry('already-sent','ALREADY_SENT'),entry('resume-one','RESUME_FIRST'),entry('resume-two','RESUME_SECOND')]},
        edit:{entry:entry('already-edited','ALREADY_SENT_EDIT'),index:0,draft:previousDraft}};
      const start=fixture.data.calls.length;await fixture.openMentionChat('composer-resume-json',{composerState,messages:[{role:'user',content:'ALREADY_SENT',queueEntryId:'already-sent'},{role:'assistant',status:'complete',content:'Existing answer'},
        {role:'user',content:'ALREADY_SENT_EDIT',queueEntryId:'already-edited'},{role:'assistant',status:'complete',content:'Edited turn already answered'}]});
      const pane=fixture.composerPane('composer-resume-json');await fixture.until(()=>!fixture.field(pane,'chat-model').disabled);await window.YAAMChat.flushPendingState();
      const restored=fixture.composerSnapshot(pane),stored=fixture.composerJson('composer-resume-json');await new Promise(resolve=>setTimeout(resolve,250));const idle=fixture.data.calls.length===start;
      fixture.field(pane,'chat-queue-pause').click();await fixture.until(()=>fixture.data.calls.length===start+1);const first=fixture.data.calls[start];
      fixture.finish(start,'First resume answer');await fixture.until(()=>fixture.data.calls.length===start+2);const second=fixture.data.calls[start+1];
      fixture.finish(start+1,'Second resume answer');await fixture.until(()=>!fixture.field(pane,'chat-send').classList.contains('is-stop'));await window.YAAMChat.flushPendingState();
      return {restored,stored,idle,first,second,final:fixture.composerJson('composer-resume-json')};
    })()`);
    assert.deepEqual(result.restored.queue,['RESUME_FIRST','RESUME_SECOND']);assert.equal(result.restored.paused,true);assert.equal(result.idle,true);
    assert.deepEqual(result.stored.composerState.queue.pending.map(item=>item.text),['RESUME_FIRST','RESUME_SECOND']);assert.deepEqual(result.stored.messages.map(item=>item.content),['ALREADY_SENT','Existing answer','ALREADY_SENT_EDIT','Edited turn already answered']);
    assert.equal(result.restored.text,'DRAFT_NOT_IN_CONTEXT');assert.equal(result.restored.editing,false);assert.equal(result.stored.composerState.edit,undefined);
    assert.match(result.first.prompt,/ALREADY_SENT/);assert.match(result.first.prompt,/RESUME_FIRST/);assert.doesNotMatch(result.first.prompt,/RESUME_SECOND|DRAFT_NOT_IN_CONTEXT/);
    assert.match(result.second.prompt,/First resume answer/);assert.match(result.second.prompt,/RESUME_SECOND/);assert.equal(result.first.provider,'openai');assert.equal(result.second.provider,'openai');
    assert.equal(result.final.messages.filter(item=>item.role==='user'&&item.content==='ALREADY_SENT').length,1);assert.deepEqual(result.final.composerState.queue.pending,[]);assert.equal(result.final.composerState.draft.text,'DRAFT_NOT_IN_CONTEXT');
  });

  await test('failed chat deletion or process termination preserves queued entries, the unfinished edit and its original draft through JSON recovery',async()=>{
    for(const failure of ['delete','abort']){
      const result=await page(`(async()=>{
        const failure=${JSON.stringify(failure)},id='composer-delete-failed-'+failure;await fixture.openMentionChat(id);
        const pane=fixture.composerPane(id),api=window.YAAMChat.forElement(fixture.field(pane,'chat-input')),start=fixture.data.calls.length;
        fixture.paneInput(pane,'ACTIVE_BEFORE_FAILED_DELETE',true);await fixture.until(()=>fixture.data.calls.length===start+1);
        fixture.enter('KEEP_PENDING');fixture.enter('KEEP_EDITED_ENTRY');fixture.input('KEEP_ORIGINAL_DRAFT');api.composeQuote('KEEP_ORIGINAL_QUOTE');
        fixture.queueAction('KEEP_EDITED_ENTRY','edit');await fixture.until(()=>fixture.field(pane,'chat-input').value==='KEEP_EDITED_ENTRY');fixture.input('KEEP_UNSAVED_EDIT');api.composeQuote('KEEP_EDIT_QUOTE');
        await window.YAAMChat.flushPendingState();const before=fixture.composerSnapshot(pane),originalDelete=window.YAAM.deleteChat,originalAbort=window.YAAM.abortChat;let deleteCalls=0;
        window.YAAM.deleteChat=async()=>{deleteCalls++;return {ok:false,errorKey:'Could not delete the chat.',detail:'Offline deletion failure'};};
        if(failure==='abort')window.YAAM.abortChat=async()=>{throw Error('Offline termination failure');};
        let deleted;
        try {deleted=await api.deleteConversation();}
        finally {window.YAAM.deleteChat=originalDelete;window.YAAM.abortChat=originalAbort;}
        if(failure==='abort')fixture.finish(start,'Original run completed after failed termination');
        await fixture.until(()=>!api.isRunning);await window.YAAMChat.flushPendingState();
        const after=fixture.composerSnapshot(pane),stored=fixture.composerJson(id),exists=Boolean(document.querySelector('#chat-history-list [data-chat-id="'+id+'"]'));
        const fresh=await fixture.restoreComposerJson(stored,id+'-json');return {before,after,stored,exists,deleted,deleteCalls,restored:fixture.composerSnapshot(fresh),calls:fixture.data.calls.length-start};
      })()`);
      assert.equal(result.deleted.ok,false);assert.equal(result.exists,true);assert.equal(result.calls,1);assert.equal(result.deleteCalls,failure==='delete'?1:0);
      assert.deepEqual(result.after,{...result.before,paused:true});assert.deepEqual(result.restored,result.after);
      assert.deepEqual(result.stored.composerState.queue.pending.map(item=>item.text),['KEEP_PENDING']);assert.equal(result.stored.composerState.queue.paused,true);
      assert.equal(result.stored.composerState.draft.text,'KEEP_UNSAVED_EDIT');assert.deepEqual(result.stored.composerState.draft.quotes,['KEEP_EDIT_QUOTE']);
      assert.equal(result.stored.composerState.edit.entry.text,'KEEP_EDITED_ENTRY');assert.equal(result.stored.composerState.edit.draft.text,'KEEP_ORIGINAL_DRAFT');assert.deepEqual(result.stored.composerState.edit.draft.quotes,['KEEP_ORIGINAL_QUOTE']);
    }
  });

  await test('closing freezes all queues before awaiting persistence so an active completion cannot dispatch pending prompts',async()=>{
    const result=await page(`(async()=>{
      window.YAAMChat.cancelPendingClose();
      for(const request of fixture.data.requests){if(request.resolve)request.resolve({ok:true,cancelled:true,stdout:request.stdout||''});}
      await fixture.settle();
      await fixture.openMentionChat('composer-close-race');const pane=fixture.composerPane('composer-close-race'),start=fixture.data.calls.length;
      fixture.paneInput(pane,'CLOSE_ACTIVE',true);await fixture.until(()=>fixture.data.calls.length===start+1);fixture.enter('CLOSE_PENDING');fixture.input('CLOSE_DRAFT');await window.YAAMChat.flushPendingState();
      fixture.data.holdComposerSave='composer-close-race';fixture.input('CLOSE_DRAFT_LAST_KEYSTROKE');const closing=window.YAAMChat.flushPendingState({closing:true});
      try {
        await fixture.until(()=>fixture.data.pendingComposerSaves.length>0);fixture.finish(start,'Completed while the save was pending');await fixture.until(()=>!window.YAAMChat.forElement(fixture.field(pane,'chat-input')).isRunning);
        const beforeSave={calls:fixture.data.calls.length-start,queue:fixture.composerSnapshot(pane).queue};delete fixture.data.holdComposerSave;for(const resolve of fixture.data.pendingComposerSaves.splice(0))resolve();await closing;
        await window.YAAMChat.flushPendingState({closing:true});const stored=fixture.composerJson('composer-close-race');window.YAAMChat.cancelPendingClose();await fixture.settle();const noAutoResume=fixture.data.calls.length===start+1;
        const fresh=await fixture.restoreComposerJson(stored,'composer-close-race-json'),restored=fixture.composerSnapshot(fresh),calls=fixture.data.calls.length-start;
        await fixture.openMentionChat('composer-final-flush');const finalPane=fixture.composerPane('composer-final-flush'),finalIndex=fixture.data.calls.length;
        fixture.paneInput(finalPane,'FINAL_FLUSH_ACTIVE',true);await fixture.until(()=>fixture.data.calls.length===finalIndex+1);fixture.enter('FINAL_FLUSH_PENDING');
        fixture.emit(finalIndex,'PARTIAL_BEFORE_CLOSING');await fixture.settle();await window.YAAMChat.flushPendingState();
        await window.YAAMChat.flushPendingState({closing:true});const firstSnapshot=fixture.composerJson('composer-final-flush');
        let finalSettled=false;const finalFlush=window.YAAMChat.flushPendingState().then(()=>{finalSettled=true;});await fixture.settle();
        const waitsForTurn=!finalSettled;fixture.finish(finalIndex,'FINAL_RESPONSE_AFTER_STOP');await fixture.until(()=>finalSettled);await finalFlush;
        const finalSnapshot=fixture.composerJson('composer-final-flush');
        return {beforeSave,stored,noAutoResume,restored,calls,firstSnapshot,waitsForTurn,finalSnapshot,finalCalls:fixture.data.calls.length-finalIndex};
      } finally {delete fixture.data.holdComposerSave;for(const resolve of fixture.data.pendingComposerSaves.splice(0))resolve();await closing;window.YAAMChat.cancelPendingClose();}
    })()`);
    assert.deepEqual(result.beforeSave,{calls:1,queue:['CLOSE_PENDING']});assert.equal(result.noAutoResume,true);assert.equal(result.calls,1);
    assert.equal(result.stored.composerState.queue.paused,true);assert.deepEqual(result.stored.composerState.queue.pending.map(item=>item.text),['CLOSE_PENDING']);
    assert.equal(result.stored.composerState.draft.text,'CLOSE_DRAFT_LAST_KEYSTROKE');assert.equal(result.stored.messages.filter(item=>item.role==='user'&&item.content==='CLOSE_ACTIVE').length,1);
    assert.deepEqual(result.restored.queue,['CLOSE_PENDING']);assert.equal(result.restored.paused,true);assert.equal(result.restored.text,'CLOSE_DRAFT_LAST_KEYSTROKE');
    assert.equal(result.firstSnapshot.messages.at(-1).content,'PARTIAL_BEFORE_CLOSING');assert.equal(result.firstSnapshot.messages.at(-1).status,'running');
    assert.equal(result.waitsForTurn,true);assert.equal(result.finalSnapshot.messages.at(-1).content,'FINAL_RESPONSE_AFTER_STOP');assert.equal(result.finalSnapshot.messages.at(-1).status,'complete');
    assert.deepEqual(result.finalSnapshot.composerState.queue.pending.map(item=>item.text),['FINAL_FLUSH_PENDING']);assert.equal(result.finalSnapshot.composerState.queue.paused,true);assert.equal(result.finalCalls,1);
  });

  await test('history identifiers distinguish duplicate titles, update with language and fit without displaying chat dates in both themes', async () => {
    win.setContentSize(1100,720);
    const result = await page(`(async () => {
      const listChats = window.YAAM.listChats, getI18n = window.YAAM.getI18nSync;
      const history = document.getElementById('chat-history');
      const oldWidth = document.documentElement.style.getPropertyValue('--chat-history-width');
      const oldTheme = document.documentElement.dataset.theme;
      const seed = {title:'Conversazione sui delfini',provider:'openai',model:'gpt-5.4',effort:'medium',createdAt:'2026-09-01T10:15:00Z',updatedAt:'2026-09-15T20:30:00Z',messages:[{role:'user',content:'Conversazione sui delfini'}]};
      const ids = ['identifier-first','identifier-second','identifier-long','identifier-draft'];
      ids.forEach((id,index) => {fixture.data.chats[id] = {...seed,id,identifier:index===3?undefined:{word:index===1?'dolphin':'pineapple',suffix:index===2?'123456789012345678901234567890':'1'},...(index===3?{draftOnly:true,messages:[]}: {})};});
      let language = 'it';
      const idLabels=${JSON.stringify({en:'Chat ID:',it:require('./flat-translations.cjs').it['Chat ID:']})};
      window.YAAM.getI18nSync = () => ({...getI18n(),language,translations:{...getI18n().translations,'Chat ID:':idLabels[language]}});
      window.YAAM.listChats = async () => ({ok:true,chats:ids.map(id => {
        const chat=fixture.data.chats[id],identifier=chat.identifier;
        const word=language==='it'?{pineapple:'ananas',dolphin:'delfino'}[identifier?.word]:identifier?.word;
        return {...chat,identifierLabel:identifier?word+(identifier.suffix==='1'?'':identifier.suffix):undefined};
      })});
      const row = id => document.querySelector('#chat-history-list [data-chat-id="'+id+'"]');
      const labels = () => ids.map(id => row(id)?.querySelector('.chat-history-identifier')?.textContent || '');
      const changeLanguage = async next => {language=next;window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.settle();};
      try {
        history.classList.remove('is-collapsed');
        document.documentElement.style.setProperty('--chat-history-width','180px');
        window.YAAMChat.show();await fixture.until(() => row(ids[0])?.querySelector('.chat-history-identifier'));
        const italian=labels(),sameTitles=ids.slice(0,2).map(id=>row(id).querySelector('.chat-history-title').textContent);
        const rowTexts=()=>ids.map(id=>row(id).innerText);
        const italianRows=rowTexts();
        const dimensions=[];
        for(const theme of ['light','dark']) {
          document.documentElement.dataset.theme=theme;await new Promise(resolve=>setTimeout(resolve,200));
          dimensions.push(...ids.slice(0,3).map(id=>{
            const item=row(id),name=item.querySelector('.chat-history-title'),identifier=item.querySelector('.chat-history-identifier');
            const rect=node=>{const r=node.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width};};
            return {theme,item:rect(item),name:rect(name),identifier:rect(identifier),
              font:parseFloat(getComputedStyle(identifier).fontSize),titleFont:parseFloat(getComputedStyle(name).fontSize),
              overflow:item.scrollWidth>item.clientWidth+1,ellipsis:getComputedStyle(identifier).textOverflow,
              description:item.querySelector('.chat-history-open').getAttribute('aria-label'),tooltip:identifier.title};
          }));
        }
        await changeLanguage('en');const english=labels(),englishRows=rowTexts();
        await window.YAAM.renameChat(ids[0],'Titolo rinominato');window.YAAMChat.show();await fixture.settle();
        const renamed={title:row(ids[0]).querySelector('.chat-history-title').textContent,identifier:labels()[0],stored:fixture.data.chats[ids[0]].identifier};
        await changeLanguage('it');
        // A language switch must repaint even when the catalog itself is
        // unchanged (custom identifiers, for example, are language-neutral).
        const fixedCatalog=await window.YAAM.listChats();window.YAAM.listChats=async()=>fixedCatalog;
        await changeLanguage('en');const englishIdLabel=row(ids[0]).querySelector('.chat-history-id-label').textContent;
        await changeLanguage('it');const italianIdLabel=row(ids[0]).querySelector('.chat-history-id-label').textContent;
        const r=history.getBoundingClientRect();fixture.identifierCapture={x:Math.floor(r.left),y:Math.floor(r.top),width:Math.floor(r.width),height:Math.floor(r.height)};
        fixture.restoreIdentifierTest=()=>{window.YAAM.listChats=listChats;window.YAAM.getI18nSync=getI18n;document.documentElement.style.setProperty('--chat-history-width',oldWidth);document.documentElement.dataset.theme=oldTheme;window.YAAMChat.show();};
        return {italian,english,sameTitles,dimensions,renamed,englishIdLabel,italianIdLabel,englishRows,italianRows};
      } catch(error) {
        window.YAAM.listChats=listChats;window.YAAM.getI18nSync=getI18n;throw error;
      }
    })()`);
    fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-identifiers.png'),(await win.webContents.capturePage(await page('fixture.identifierCapture'))).toPNG());
    await page('fixture.restoreIdentifierTest()');
    assert.deepEqual(result.italian.slice(0,2), ['ananas','delfino']);
    assert.deepEqual(result.english.slice(0,2), ['pineapple','dolphin']);
    assert.equal(result.italian[2], 'ananas123456789012345678901234567890');
    assert.equal(result.italian[3], '');
    assert.equal(result.english[3], '');
    assert.equal(result.sameTitles[0],result.sameTitles[1]);
    assert.equal(result.englishIdLabel,'Chat ID:');
    assert.equal(result.italianIdLabel,'ID chat:');
    for (const text of [...result.italianRows, ...result.englishRows]) {
      assert.doesNotMatch(text, /(?:Created at:|Creata il:|2026-09-01|2026-09-15)/);
    }
    for(const metrics of result.dimensions) {
      assert.ok(metrics.name.bottom <= metrics.identifier.top + 1);
      assert.ok(metrics.identifier.left >= metrics.item.left - 1 && metrics.identifier.right <= metrics.item.right + 1);
      assert.ok(metrics.font < metrics.titleFont);
      assert.equal(metrics.overflow,false);
      assert.equal(metrics.ellipsis,'ellipsis');
      assert.ok(metrics.description.includes(metrics.tooltip));
    }
    assert.deepEqual(result.renamed,{title:'Titolo rinominato',identifier:'pineapple',stored:{word:'pineapple',suffix:'1'}});
  });

  await page(`(() => {
    const previous=window.YAAM.getI18nSync;fixture.identityLanguage='it';
    window.YAAM.getI18nSync=()=>({...previous(),language:fixture.identityLanguage,translations:{...previous().translations,
      'Chat identifier':'Identificativo della chat','Identifier color':'Colore dell’identificativo',
      'Use 1–50 letters (A–Z) or numbers for the chat identifier.':'Usa da 1 a 50 lettere (A–Z) o numeri per l’identificativo della chat.',
      'This chat identifier is already in use.':'Questo identificativo della chat è già in uso.',
      'Choose a valid identifier color.':'Scegli un colore valido per l’identificativo.'}});
    fixture.identityInput=(value,field='chat-rename-identifier')=>{const input=document.getElementById(field);input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));};
    fixture.identityJson=id=>JSON.parse(JSON.stringify(fixture.data.chats[id]));
    fixture.identityLabel=id=>fixture.renameRow(id)?.querySelector('.chat-history-identifier')?.textContent||'';
    fixture.identityError=()=>({visible:!document.getElementById('chat-rename-error').hidden,text:document.getElementById('chat-rename-error').textContent,
      role:document.getElementById('chat-rename-error').getAttribute('role'),field:document.activeElement?.id,
      invalid:document.activeElement?.getAttribute('aria-invalid'),description:document.activeElement?.getAttribute('aria-describedby')});
    fixture.identityBackground=element=>{
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const context=canvas.getContext('2d',{willReadFrequently:true});
      context.fillStyle='#fff';context.fillRect(0,0,1,1);const ancestors=[];for(let node=element;node;node=node.parentElement)ancestors.unshift(node);
      for(const node of ancestors){context.fillStyle=getComputedStyle(node).backgroundColor;context.fillRect(0,0,1,1);}
      return [...context.getImageData(0,0,1,1).data].slice(0,3);
    };
  })()`);

  await test('identifier validation and uniqueness errors stay inline and title, identifier and color commit atomically without touching the composer',async()=>{
    const result=await page(`(async()=>{
      await fixture.openMentionChat('identity-conflict-auto',{identifier:{word:'dolphin',suffix:'1'},messages:[{role:'user',content:'Existing dolphin'}]});
      await fixture.openMentionChat('identity-conflict-accent',{identifier:{word:'coffee',suffix:'1'},messages:[{role:'user',content:'Existing coffee'}]});
      await fixture.openMentionChat('identity-conflict-custom',{identifier:{custom:'Ocean42'},messages:[{role:'user',content:'Existing custom'}]});
      const id='identity-edit-validation';await fixture.openMentionChat(id,{identifier:{word:'dolphin',suffix:'2'},identifierColor:'#336699',title:'Original title',createdAt:'2026-09-01T10:00:00Z',updatedAt:'2026-09-02T10:00:00Z',extra:{preserve:'metadata'},messages:[{role:'user',content:'Original prompt'},{role:'assistant',status:'complete',content:'Original answer'}]});
      fixture.input('Private draft kept during rename');await window.YAAMChat.flushPendingState();const original=fixture.identityJson(id),before=fixture.renameDraft(),calls=fixture.data.calls.length;
      await fixture.openRename(id);fixture.renameInput('Atomic title');fixture.identityInput('#cc3355','chat-rename-color');
      const invalid=[],beforeInvalid=fixture.data.renamed.length;
      for(const value of ['', 'bad id', 'éclair', 'bad-id', 'X'.repeat(51)]){
        fixture.identityInput(value);fixture.submitRename();await fixture.settle();invalid.push({...fixture.identityError(),calls:fixture.data.renamed.length-beforeInvalid});
      }
      const duplicates=[];
      for(const value of ['dELFiNo','oCEAN42','CAFFE']){
        fixture.identityInput(value);fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-confirm').disabled&&!document.getElementById('chat-rename-error').hidden);
        duplicates.push({...fixture.identityError(),unchanged:JSON.stringify(fixture.data.chats[id])===JSON.stringify(original)});
      }
      fixture.identityInput('Delfino42');fixture.data.renameResult={ok:false,errorKey:'Choose a valid identifier color.',errorField:'identifierColor'};fixture.submitRename();
      await fixture.until(()=>!document.getElementById('chat-rename-confirm').disabled&&!document.getElementById('chat-rename-error').hidden);
      const failed={...fixture.identityError(),unchanged:JSON.stringify(fixture.data.chats[id])===JSON.stringify(original)};
      delete fixture.data.renameResult;fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-dialog').open);
      return {original,before,after:fixture.renameDraft(),invalid,duplicates,failed,saved:fixture.identityJson(id),payload:fixture.data.renamed.at(-1),label:fixture.identityLabel(id),calls:fixture.data.calls.length-calls};
    })()`);
    for(const invalid of result.invalid){assert.equal(invalid.visible,true);assert.match(invalid.text,/1 a 50/);assert.equal(invalid.calls,0);assert.equal(invalid.field,'chat-rename-identifier');assert.equal(invalid.invalid,'true');assert.match(invalid.description,/chat-rename-error/);assert.equal(invalid.role,'alert');}
    for(const duplicate of result.duplicates){assert.match(duplicate.text,/già in uso/);assert.equal(duplicate.unchanged,true);assert.equal(duplicate.field,'chat-rename-identifier');assert.equal(duplicate.invalid,'true');}
    assert.match(result.failed.text,/colore valido/);assert.equal(result.failed.field,'chat-rename-color');assert.equal(result.failed.invalid,'true');assert.equal(result.failed.unchanged,true);
    assert.deepEqual(result.saved,{...result.original,title:'Atomic title',titleEdited:true,identifier:{custom:'Delfino42'},identifierColor:'#cc3355'});
    assert.deepEqual(result.payload,{id:'identity-edit-validation',title:'Atomic title',changes:{identifier:'Delfino42',identifierColor:'#cc3355'}});
    assert.deepEqual(result.after,result.before);assert.equal(result.calls,0);assert.equal(result.label,'Delfino42');
  });

  await test('identifier color previews immediately, cancel preserves JSON, and the 50-character custom value persists across language, themes and narrow history',async()=>{
    const opened=await page(`(async()=>{
      const id='identity-color-preview';await fixture.openMentionChat(id,{identifier:{custom:'BlueDolphin9'},identifierColor:'#3b82f6',title:'Color identity',messages:[{role:'user',content:'Keep this transcript'}]});
      fixture.input('Keep this draft');await window.YAAMChat.flushPendingState();const original=fixture.identityJson(id),renames=fixture.data.renamed.length,calls=fixture.data.calls.length;
      await fixture.openRename(id);const input=document.getElementById('chat-rename-identifier'),color=document.getElementById('chat-rename-color'),preview=document.getElementById('chat-rename-identifier-preview');
      const initial={value:input.value,maximum:input.maxLength,type:color.type,color:color.value,text:preview.textContent};fixture.identityInput('Canceled99');fixture.identityInput('#cf3490','chat-rename-color');
      const changed={text:preview.textContent,color:getComputedStyle(preview).color};fixture.click('#chat-rename-cancel');await fixture.settle();
      const canceled={calls:fixture.data.renamed.length-renames,unchanged:JSON.stringify(fixture.data.chats[id])===JSON.stringify(original)};
      await fixture.openRename(id);input.focus();input.select();fixture.identityColorTest={id,original,calls};return {initial,changed,canceled};
    })()`);
    assert.deepEqual(opened.initial,{value:'BlueDolphin9',maximum:50,type:'color',color:'#3b82f6',text:'BlueDolphin9'});
    assert.deepEqual(opened.changed,{text:'Canceled99',color:'rgb(207, 52, 144)'});assert.deepEqual(opened.canceled,{calls:0,unchanged:true});
    await win.webContents.insertText('A'.repeat(55));
    const saved=await page(`(async()=>{
      const maximum=document.getElementById('chat-rename-identifier').value;fixture.identityInput('#cf3490','chat-rename-color');fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-dialog').open);
      const {id,original,calls}=fixture.identityColorTest;return {maximum,original,saved:fixture.identityJson(id),calls:fixture.data.calls.length-calls};
    })()`);
    assert.equal(saved.maximum,'A'.repeat(50));assert.deepEqual(saved.saved,{...saved.original,identifier:{custom:'A'.repeat(50)},identifierColor:'#cf3490'});assert.equal(saved.calls,0);
    win.setContentSize(1000,600);
    try {
      await page(`(() => {fixture.identityOldWidth=document.documentElement.style.getPropertyValue('--chat-history-width');document.documentElement.style.setProperty('--chat-history-width','180px');document.getElementById('chat-history').classList.remove('is-collapsed')})()`);
      for(const theme of ['light','dark']){
        const metrics=await page(`(async()=>{
          document.documentElement.dataset.theme=${JSON.stringify(theme)};await new Promise(resolve=>setTimeout(resolve,300));const row=fixture.renameRow('identity-color-preview');row.scrollIntoView({block:'center'});await fixture.settle();
          const label=row.querySelector('.chat-history-identifier'),rename=row.querySelector('.chat-history-rename'),trash=row.querySelector('.chat-history-delete');
          const colors=window.YAAMChatIdentifierColors.IDENTIFIER_COLORS;
          return {row:fixture.rect(row),label:fixture.rect(label),rename:fixture.rect(rename),trash:fixture.rect(trash),text:label.textContent,color:getComputedStyle(label).color,ellipsis:getComputedStyle(label).textOverflow,overflow:row.scrollWidth>row.clientWidth+1,
            palette:[...colors],background:fixture.identityBackground(document.getElementById('chat-history')),selected:fixture.identityBackground(label)};
        })()`);
        assert.equal(metrics.text,'A'.repeat(50));assert.equal(metrics.color,'rgb(207, 52, 144)');assert.equal(metrics.ellipsis,'ellipsis');assert.equal(metrics.overflow,false);
        assert.ok(metrics.label.left>=metrics.row.left-1&&metrics.label.right<=metrics.rename.left+1);assert.ok(metrics.rename.right<=metrics.trash.left+1&&metrics.trash.right<=metrics.row.right+1);
        fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-identifier-color-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());
        const hoverTarget=await page(`(async()=>{const row=document.querySelector('.chat-history-item:not(.is-current):not([aria-busy="true"])');row.scrollIntoView({block:'center'});await fixture.settle();fixture.identityHoverId=row.dataset.chatId;return fixture.rect(row)})()`);
        win.webContents.sendInputEvent({type:'mouseMove',x:Math.round(hoverTarget.left+12),y:Math.round(hoverTarget.top+12)});
        const hovered=await page(`(async()=>{await new Promise(resolve=>setTimeout(resolve,300));const row=fixture.renameRow(fixture.identityHoverId);return {matches:row.matches(':hover'),background:fixture.identityBackground(row)}})()`);
        assert.equal(hovered.matches,true);
        // Ordinary hover underlines the title. Only the selected row has a tinted background.
        assert.deepEqual(hovered.background,metrics.background);
        assert.notDeepEqual(metrics.selected,metrics.background);
        const luminance=rgb=>rgb.map(channel=>channel/255).map(channel=>channel<=0.04045?channel/12.92:((channel+0.055)/1.055)**2.4).reduce((sum,channel,index)=>sum+channel*[0.2126,0.7152,0.0722][index],0);
        const contrast=(a,b)=>(Math.max(luminance(a),luminance(b))+0.05)/(Math.min(luminance(a),luminance(b))+0.05);
        assert.equal(metrics.palette.length,16);assert.equal(new Set(metrics.palette).size,16);
        const ratios=metrics.palette.flatMap(color=>{
          const rgb=color.slice(1).match(/../g).map(channel=>Number.parseInt(channel,16));
          return [metrics.background,metrics.selected,hovered.background].map(background=>{const ratio=contrast(rgb,background);assert.ok(ratio>=3,theme+' '+color+' contrast '+ratio.toFixed(3)+' on '+background);return ratio;});
        });
        process.stdout.write('PALETTE '+JSON.stringify({theme,background:metrics.background,selected:metrics.selected,hover:hovered.background,minimumContrast:Math.min(...ratios)})+'\n');
        const dialog=await page(`(async()=>{
          await fixture.openRename('identity-color-preview');await new Promise(resolve=>setTimeout(resolve,300));
          const box=document.querySelector('#chat-rename-dialog .modal-box');return {box:fixture.rect(box),width:innerWidth,height:innerHeight,overflow:box.scrollWidth>box.clientWidth+1,
            fields:['chat-rename-input','chat-rename-identifier','chat-rename-color','chat-rename-identifier-preview','chat-rename-confirm'].map(id=>({id,...fixture.rect(document.getElementById(id))}))};
        })()`);
        assert.equal(dialog.overflow,false);assert.ok(dialog.box.left>=0&&dialog.box.right<=dialog.width&&dialog.box.top>=0&&dialog.box.bottom<=dialog.height);
        for(const field of dialog.fields)assert.ok(field.left>=dialog.box.left-1&&field.right<=dialog.box.right+1&&field.top>=dialog.box.top-1&&field.bottom<=dialog.box.bottom+1,field.id+' stays within the dialog');
        fs.writeFileSync(path.join(screenshotRoot,'YAAM-chat-identifier-dialog-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());
        await page(`(async()=>{fixture.click('#chat-rename-cancel');await fixture.settle()})()`);
      }
      const restored=await page(`(async()=>{
        const stored=fixture.identityJson('identity-color-preview');fixture.identityLanguage='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.until(()=>fixture.identityLabel(stored.id)==='A'.repeat(50));
        const english=fixture.identityLabel(stored.id),fresh={...stored,id:'identity-color-json',title:'identity-color-json'};await fixture.openMentionChat(fresh.id,fresh);await fixture.settle();
        const row=fixture.renameRow(fresh.id);return {english,label:row.querySelector('.chat-history-identifier').textContent,color:getComputedStyle(row.querySelector('.chat-history-identifier')).color,stored:fixture.identityJson(fresh.id),calls:fixture.data.calls.length-fixture.identityColorTest.calls};
      })()`);
      assert.equal(restored.english,'A'.repeat(50));assert.equal(restored.label,restored.english);assert.equal(restored.color,'rgb(207, 52, 144)');assert.deepEqual(restored.stored.identifier,{custom:'A'.repeat(50)});assert.equal(restored.stored.identifierColor,'#cf3490');assert.equal(restored.calls,0);
    } finally {await page(`(()=>{fixture.identityLanguage='it';document.documentElement.dataset.theme='light';document.documentElement.style.setProperty('--chat-history-width',fixture.identityOldWidth);window.dispatchEvent(new Event('YAAM:language-changed'))})()`);win.setContentSize(1100,720);}
  });

  await test('title-only edits preserve automatic accented identifiers and a draft keeps its assigned identifier when changing color before the first message',async()=>{
    const result=await page(`(async()=>{
      const calls=fixture.data.calls.length;await fixture.openMentionChat('identity-automatic-accent',{identifier:{word:'coffee',suffix:'1'},identifierColor:'#a78bfa',title:'Automatic identity',messages:[{role:'user',content:'Preserve automatic naming'}]});
      await fixture.openRename('identity-automatic-accent');const initial=document.getElementById('chat-rename-identifier').value;fixture.renameInput('Only the title changes');fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-dialog').open);
      const automatic=fixture.identityJson('identity-automatic-accent'),payload=fixture.data.renamed.at(-1);fixture.identityLanguage='en';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.until(()=>fixture.identityLabel(automatic.id)==='coffee');const english=fixture.identityLabel(automatic.id);
      fixture.identityLanguage='it';window.dispatchEvent(new Event('YAAM:language-changed'));await fixture.openMentionChat('identity-empty-draft',{draftOnly:true,identifier:{word:'dolphin',suffix:'42'},identifierColor:'#a78bfa',messages:[],title:'Draft before first message'});
      await fixture.openRename('identity-empty-draft');const draftIdentifier=document.getElementById('chat-rename-identifier').value;fixture.identityInput('#ff8800','chat-rename-color');fixture.submitRename();await fixture.until(()=>!document.getElementById('chat-rename-dialog').open);
      const draft=fixture.identityJson('identity-empty-draft'),draftPayload=fixture.data.renamed.at(-1),label=fixture.identityLabel('identity-empty-draft'),callsBeforePrompt=fixture.data.calls.length-calls;
      await fixture.until(()=>!document.getElementById('chat-model').disabled);const request=fixture.data.calls.length;fixture.enter('First actual prompt chooses the title');await fixture.until(()=>fixture.data.calls.length===request+1);
      fixture.finish(request,'An answer from the test fixture');await fixture.until(()=>fixture.data.chats['identity-empty-draft'].messages.some(message=>message.role==='assistant'&&message.status==='complete'));await window.YAAMChat.flushPendingState();
      return {initial,automatic,payload,english,draftIdentifier,draft,draftPayload,label,callsBeforePrompt,promoted:fixture.identityJson('identity-empty-draft'),calls:fixture.data.calls.length-calls};
    })()`);
    assert.equal(result.initial,'caffè');assert.deepEqual(result.automatic.identifier,{word:'coffee',suffix:'1'});assert.equal(result.automatic.identifierColor,'#a78bfa');assert.equal(result.english,'coffee');
    assert.equal(result.payload.changes?.identifier,undefined);assert.equal(result.payload.changes?.identifierColor,undefined);
    assert.equal(result.draftIdentifier,'delfino42');assert.deepEqual(result.draft.identifier,{word:'dolphin',suffix:'42'});assert.equal(result.label,'delfino42');assert.deepEqual(result.draft.messages,[]);assert.equal(result.draft.draftOnly,true);assert.equal(result.draft.identifierColor,'#ff8800');
    assert.deepEqual(result.draftPayload.changes,{identifierColor:'#ff8800'});assert.equal(result.callsBeforePrompt,0);assert.equal(result.draft.titleEdited,undefined);assert.equal(result.draft.title,'Draft before first message');
    assert.equal(result.promoted.title,'First actual prompt chooses the title');assert.equal(result.promoted.titleEdited,undefined);assert.equal(result.promoted.draftOnly,undefined);assert.equal(result.promoted.identifierColor,'#ff8800');assert.deepEqual(result.promoted.identifier,result.draft.identifier);assert.equal(result.calls,1);
  });

  await test('a follow-up in a chat with earlier messages sends that history to the model first', async () => {
    const parse = (prompt) => {
      const history = JSON.parse(prompt.split('Conversation history (JSON):')[1].split('Current user message (JSON):')[0].trim());
      const current = JSON.parse(prompt.split('Current user message (JSON):')[1].trim());
      return { history, current, order: prompt.indexOf('Conversation history (JSON):') < prompt.indexOf('Current user message (JSON):') };
    };
    win.setContentSize(1100, 720);
    const result = await page(`(async () => {
      const seed = {id:'chat-follow-up-context',title:'Follow-up context',provider:'openai',model:'gpt-5.4',effort:'medium',messages:[
        {role:'user',content:'Mi chiamo Luca'},
        {role:'assistant',content:'<<<YAAM_THINK>>>hidden<<<END_YAAM_THINK>>>\\nCiao Luca!',answerText:'',status:'complete'},
      ]};
      fixture.data.chats[seed.id] = JSON.parse(JSON.stringify(seed));
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + seed.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === seed.id);
      const index = fixture.data.calls.length;
      fixture.enter('Come mi chiamo?');
      await fixture.until(() => fixture.data.calls.length === index + 1);
      const first = fixture.data.calls[index].prompt;
      fixture.finish(index, 'Ti chiami Luca');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      const next = fixture.data.calls.length;
      fixture.enter('Ripeti il mio nome');
      await fixture.until(() => fixture.data.calls.length === next + 1);
      const follow = fixture.data.calls[next].prompt;
      fixture.finish(next, 'Luca');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      return { first, follow };
    })()`);
    const first = parse(result.first);
    const follow = parse(result.follow);
    assert.deepEqual(first.history.map(item => [item.role, item.content]), [['user', 'Mi chiamo Luca'], ['assistant', 'Ciao Luca!']]);
    assert.equal(first.current.content, 'Come mi chiamo?');
    assert.equal(first.order, true);
    assert.doesNotMatch(result.first, /hidden/);
    assert.deepEqual(follow.history.map(item => [item.role, item.content]), [
      ['user', 'Mi chiamo Luca'], ['assistant', 'Ciao Luca!'], ['user', 'Come mi chiamo?'], ['assistant', 'Ti chiami Luca'],
    ]);
    assert.equal(follow.current.content, 'Ripeti il mio nome');
    assert.equal(follow.order, true);
    assert.equal((result.follow.match(/Ripeti il mio nome/g) || []).length, 1);
  });

  await test('clicking a sent image opens the file viewer and a Markdown image opens its image viewer', async () => {
    win.setContentSize(1100, 720);
    const result = await page(`(async () => {
      fixture.installImagePreviewMock();
      const canvas = document.createElement('canvas');
      canvas.width = 240; canvas.height = 120;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#367992'; ctx.fillRect(0, 0, 240, 120);
      const generated = canvas.toDataURL('image/png');
      const thumb = (() => { const c = document.createElement('canvas'); c.width = 96; c.height = 48; c.getContext('2d').fillRect(0,0,96,48); return c.toDataURL('image/png'); })();
      const full = (() => { const c = document.createElement('canvas'); c.width = 480; c.height = 240; c.getContext('2d').fillRect(0,0,480,240); return c.toDataURL('image/png'); })();
      window.YAAM.previewChatImage = async (path, options = {}) => {
        fixture.data.imagePreviews.push({ path, thumbnail: options.thumbnail === true });
        return { ok: true, src: options.thumbnail ? thumb : full };
      };
      const seed = { id: 'chat-image-zoom', title: 'Image zoom', provider: 'openai', model: 'gpt-5.4', effort: 'medium', messages: [
        { role: 'user', content: 'Guarda questa foto', attachments: [{ name: 'Delfino al tramonto.png', path: '/offline/Delfino al tramonto.png' }] },
        { role: 'assistant', status: 'complete', content: 'Ecco il delfino.\\n\\n![Delfino](' + generated + ')', answerText: 'Ecco il delfino.\\n\\n![Delfino](' + generated + ')' },
      ]};
      fixture.data.chats[seed.id] = JSON.parse(JSON.stringify(seed));
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="' + seed.id + '"] .chat-history-open'));
      fixture.click('[data-chat-id="' + seed.id + '"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === seed.id);
      await fixture.until(() => document.querySelector('.chat-msg--user .markdown-artifact-stage img')?.naturalWidth>0);
      const userPreview = document.querySelector('.chat-msg--user .chat-file-preview-open');
      const contextMenu = () => userPreview.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true}));
      contextMenu();
      document.querySelector('#chat-media-menu button[aria-label="' + t('Copy image') + '"]').click();
      await fixture.until(() => fixture.data.imagesCopied.at(-1)?.src === full);
      contextMenu();
      document.querySelector('#chat-media-menu button[aria-label="' + t('Save image') + '"]').click();
      await fixture.until(() => fixture.data.filesSaved.at(-1) === seed.messages[0].attachments[0].path);
      userPreview.click();
      await fixture.until(() => document.querySelector('#document-preview[open] .document-preview-stage img')?.naturalWidth===480);
      const userOpen = {title:document.getElementById('document-preview-title').textContent,
        modal:document.getElementById('document-preview').matches(':modal'),decoded:!!userPreview};
      YAAMDocumentPreview.close();
      const reply = document.querySelector('.chat-msg--assistant img.markdown-image');
      reply.loading = 'eager';
      await reply.decode();
      const afterUser = fixture.data.imagePreviews.length;
      reply.click();
      await fixture.until(() => document.getElementById('chat-image-preview').open && !document.getElementById('chat-image-preview-image').hidden);
      const preview = document.getElementById('chat-image-preview-image');
      const rect = preview.getBoundingClientRect();
      const generatedOpen = {
        title: document.getElementById('chat-image-preview-title').textContent,
        alt: preview.alt,
        role: reply.getAttribute('role'),
        cursor: getComputedStyle(reply).cursor,
        bounded: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
        sameSrc: preview.currentSrc === reply.currentSrc || preview.src === reply.src,
        extraDecode: fixture.data.imagePreviews.length === afterUser,
      };
      fixture.click('#chat-image-preview-close');
      await fixture.until(() => !document.getElementById('chat-image-preview').open);
      return { userOpen, generatedOpen, focus: document.activeElement === reply };
    })()`);
    assert.deepEqual(result.userOpen, { title: 'Delfino al tramonto.png', modal: true, decoded: true }, JSON.stringify(result));
    assert.equal(result.generatedOpen.title, 'Delfino', JSON.stringify(result));
    assert.equal(result.generatedOpen.alt, 'Delfino', JSON.stringify(result));
    assert.equal(result.generatedOpen.role, 'button', JSON.stringify(result));
    assert.equal(result.generatedOpen.cursor, 'zoom-in', JSON.stringify(result));
    assert.equal(result.generatedOpen.bounded, true, JSON.stringify(result));
    assert.equal(result.generatedOpen.sameSrc, true, JSON.stringify(result));
    assert.equal(result.generatedOpen.extraDecode, true, JSON.stringify(result));
    assert.equal(result.focus, true, JSON.stringify(result));
  });

  await test('the schedule button opens the local-time planner while Send still sends immediately', async () => {
    const result = await page(`(async () => {
      const pad = value => String(value).padStart(2, '0');
      const localValue = date => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
      const openSchedule = () => document.getElementById('chat-schedule-button').click();
      await fixture.openMentionChat('chat-schedule-send');
      const start = fixture.data.calls.length;
      fixture.input('');
      openSchedule();
      document.getElementById('chat-send').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 8, clientY: 8 }));
      const empty = document.getElementById('chat-schedule-menu').classList.contains('hidden');
      const scheduleIcon = getComputedStyle(document.querySelector('#chat-schedule-button .chat-schedule-icon')).maskImage;
      fixture.input('Invio immediato');
      await fixture.settle(); fixture.click('#chat-send');
      await fixture.until(() => fixture.data.calls.length === start + 1);
      fixture.finish(start, 'Risposta immediata');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      fixture.input('Messaggio sospeso'); await fixture.settle();
      document.getElementById('chat-send').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 8, clientY: 8 }));
      const sendRightClick = document.getElementById('chat-schedule-menu').classList.contains('hidden');
      openSchedule();
      await fixture.until(() => !document.getElementById('chat-schedule-menu').classList.contains('hidden'));
      const minWhen = document.getElementById('chat-schedule-when').min;
      const past = new Date(Date.now() - 60 * 60 * 1000);
      document.getElementById('chat-schedule-when').value = localValue(past);
      document.getElementById('chat-schedule-confirm').click();
      const pastRejected = {
        menuOpen: !document.getElementById('chat-schedule-menu').classList.contains('hidden'),
        draft: document.getElementById('chat-input').value,
        badgeHidden: document.getElementById('chat-scheduled-badge').classList.contains('hidden'),
        error: [...document.querySelectorAll('.chat-error .chat-error-details')].at(-1)?.textContent || '',
        minWhen,
      };
      const later = new Date(Date.now() + 60 * 60 * 1000);
      document.getElementById('chat-schedule-when').value = localValue(later);
      document.getElementById('chat-schedule-confirm').click();
      await fixture.until(() => document.getElementById('chat-input').value === '' && !document.getElementById('chat-scheduled-badge').classList.contains('hidden'));
      const afterSchedule = {
        draft: document.getElementById('chat-input').value,
        badge: document.getElementById('chat-scheduled-count').textContent,
        menu: document.getElementById('chat-schedule-menu').classList.contains('hidden'),
        heading: document.querySelector('#chat-schedule-menu .chat-provider-menu-header span').textContent,
        calls: fixture.data.calls.length - start,
      };
      document.getElementById('chat-scheduled-badge').click();
      await fixture.until(() => !document.getElementById('chat-scheduled-list').classList.contains('hidden'));
      const inlineWhenInput = document.querySelector('#chat-scheduled-list .chat-schedule-when');
      const expectedInlineWhen = inlineWhenInput.value;
      inlineWhenInput.value = localValue(past);
      inlineWhenInput.dispatchEvent(new Event('change', { bubbles: true }));
      const inlinePastRejected = {
        revertedValue: inlineWhenInput.value,
        error: [...document.querySelectorAll('.chat-error .chat-error-details')].at(-1)?.textContent || '',
      };
      const list = {
        open: !document.getElementById('chat-scheduled-list').classList.contains('hidden'),
        title: document.querySelector('#chat-scheduled-list .chat-scheduled-list-header span').textContent,
        text: document.querySelector('#chat-scheduled-list .chat-scheduled-item-text').textContent,
        when: document.querySelector('#chat-scheduled-list .chat-schedule-when').value,
      };
      document.querySelector('#chat-scheduled-list .chat-queue-icon--edit').parentElement.click();
      await fixture.until(() => document.getElementById('chat-input').value === 'Messaggio sospeso');
      const editing = {
        draft: document.getElementById('chat-input').value,
        badgeHidden: document.getElementById('chat-scheduled-badge').classList.contains('hidden'),
        banner: document.getElementById('chat-queue-edit-label').textContent,
      };
      openSchedule();
      await fixture.until(() => !document.getElementById('chat-schedule-menu').classList.contains('hidden'));
      document.getElementById('chat-schedule-when').value = localValue(later);
      document.getElementById('chat-schedule-confirm').click();
      await fixture.until(() => document.getElementById('chat-scheduled-count').textContent === '1');
      fixture.input('Secondo sospeso'); await fixture.settle();
      openSchedule();
      await fixture.until(() => !document.getElementById('chat-schedule-menu').classList.contains('hidden'));
      document.getElementById('chat-schedule-when').value = localValue(new Date(later.getTime() + 60 * 1000));
      document.getElementById('chat-schedule-confirm').click();
      await fixture.until(() => document.getElementById('chat-scheduled-count').textContent === '2');
      await window.YAAMChat.flushPendingState();
      const stored = fixture.data.chats['chat-schedule-send'].composerState;
      return { empty, sendRightClick, scheduleIcon, pastRejected, inlinePastRejected, expectedInlineWhen, afterSchedule, list, editing, count: document.getElementById('chat-scheduled-count').textContent, stored, when: list.when };
    })()`);
    assert.equal(result.empty, true);
    assert.equal(result.sendRightClick, true);
    assert.match(result.scheduleIcon, /clock\.png/);
    assert.equal(result.pastRejected.menuOpen, true);
    assert.equal(result.pastRejected.draft, 'Messaggio sospeso');
    assert.equal(result.pastRejected.badgeHidden, true);
    assert.equal(result.pastRejected.error, 'L’ora di invio deve essere nel futuro.');
    assert.match(result.pastRejected.minWhen, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(result.inlinePastRejected.revertedValue, result.expectedInlineWhen);
    assert.equal(result.inlinePastRejected.error, 'L’ora di invio deve essere nel futuro.');
    assert.deepEqual(result.afterSchedule, { draft: '', badge: '1', menu: true, heading: 'Programma invio', calls: 1 });
    assert.equal(result.list.open, true);
    assert.equal(result.list.title, 'Messaggi sospesi');
    assert.equal(result.list.text, 'Messaggio sospeso');
    assert.match(result.list.when, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.deepEqual(result.editing, { draft: 'Messaggio sospeso', badgeHidden: true, banner: 'Modifica messaggio sospeso' });
    assert.equal(result.count, '2');
    assert.equal(result.stored.scheduled.length, 2);
    assert.equal(result.stored.scheduled[0].text, 'Messaggio sospeso');
    assert.equal(result.stored.scheduled[1].text, 'Secondo sospeso');
    assert.equal(result.stored.draft.text, '');
  });

  await test('due scheduled messages send from Electron after the local time and restore from JSON', async () => {
    const result = await page(`(async () => {
      const selection = { provider: 'openai', model: 'gpt-5.4', effort: 'high', permissionMode: 'ask' };
      const overdueLater = new Date(Date.now() - 1000).toISOString();
      const overdueEarlier = new Date(Date.now() - 5000).toISOString();
      const composerState = { version: 1, draft: { text: 'Bozza da tenere', quotes: [], attachments: [], kb: [], ...selection },
        queue: { paused: true, held: true, pending: [{ id: 'manual-entry', text: 'Manual only', attachments: [], kb: [], ...selection }] },
        scheduled: [
          { id: 'sched-overdue-2', text: 'Secondo scaduto', attachments: [], kb: [], sendAt: overdueLater, ...selection },
          { id: 'sched-overdue-1', text: 'Messaggio scaduto', attachments: [], kb: [], sendAt: overdueEarlier, ...selection },
        ] };
      const start = fixture.data.calls.length;
      await fixture.openMentionChat('chat-schedule-due', { composerState, messages: [{ role: 'user', content: 'Gia inviato' }] });
      await fixture.until(() => fixture.data.calls.length === start + 1);
      const prompt = fixture.data.calls[start].prompt;
      fixture.finish(start, 'Inviato dallo scheduler');
      await fixture.until(() => fixture.data.calls.length === start + 2);
      const secondPrompt = fixture.data.calls[start + 1].prompt;
      fixture.finish(start + 1, 'Secondo inviato dallo scheduler');
      await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      await window.YAAMChat.flushPendingState();
      const stored = fixture.data.chats['chat-schedule-due'].composerState;
      return { prompt, secondPrompt, draft: document.getElementById('chat-input').value, badgeHidden: document.getElementById('chat-scheduled-badge').classList.contains('hidden'), scheduled: stored.scheduled || [], queue: stored.queue };
    })()`);
    assert.match(result.prompt, /Messaggio scaduto/);
    assert.doesNotMatch(result.prompt, /Secondo scaduto/);
    assert.doesNotMatch(result.prompt, /Bozza da tenere/);
    assert.match(result.secondPrompt, /Secondo scaduto/);
    assert.equal(result.draft, 'Bozza da tenere');
    assert.equal(result.badgeHidden, true);
    assert.deepEqual(result.scheduled, []);
    assert.equal(result.queue.held, true);
    assert.equal(result.queue.paused, true);
    assert.deepEqual(result.queue.pending.map(entry => entry.id), ['manual-entry']);
  });

  await test('scheduled messages ignore stale pauses on empty restored queues, including consumed entries', async () => {
    for (const history of [false, true]) {
      const result = await page(`(async () => {
        const selection = { provider:'claude', model:'claude-a', effort:'medium', permissionMode:'ask' };
        const old = { id:'already-consumed', text:'ALREADY_SENT', attachments:[], kb:[], ...selection };
        const composerState = { version:1, draft:{ text:'KEEP_DRAFT', attachments:[], quotes:[], kb:[], ...selection },
          queue:{ paused:true, held:true, pending:${history ? '[old]' : '[]'} },
          ${history ? "edit:{ entry:{...old,id:'consumed-edit'}, index:0, draft:{text:'KEEP_DRAFT', ...selection} }," : ''}
          scheduled:[{ id:'due', text:'SCHEDULE_RESTORED', attachments:[], kb:[], sendAt:new Date(Date.now()-1000).toISOString(), ...selection }] };
        const start=fixture.data.calls.length;
        await fixture.openMentionChat('schedule-stale-${history}', { composerState,
          messages:${history ? "[{role:'user',content:'ALREADY_SENT',queueEntryId:'already-consumed'},{role:'user',content:'EDIT_SENT',queueEntryId:'consumed-edit'}]" : '[]'} });
        await fixture.until(()=>fixture.data.calls.length===start+1);
        const sent=fixture.data.calls[start].input;
        fixture.finish(start,'Scheduled reply'); await fixture.until(()=>!YAAMChat.active().isRunning);
        await YAAMChat.flushPendingState();
        return { sent, queue:fixture.data.chats['schedule-stale-${history}'].composerState.queue,
          draft:document.getElementById('chat-input').value, pressed:document.getElementById('chat-queue-pause').getAttribute('aria-pressed') };
      })()`);
      assert.equal(result.sent,'SCHEDULE_RESTORED');
      assert.deepEqual(result.queue,{paused:false,pending:[]});
      assert.equal(result.draft,'KEEP_DRAFT'); assert.equal(result.pressed,'false');
    }
  });

  await test('a due scheduled message runs independently and keeps the manual queue paused in FIFO order', async () => {
    const result=await page(`(async()=>{
      const selection={provider:'claude',model:'claude-a',effort:'medium',permissionMode:'ask'};
      const entry=(id)=>({id,text:id,attachments:[],kb:[],...selection});
      const composerState={version:1,draft:{text:'',quotes:[],attachments:[],kb:[],...selection},
        queue:{paused:true,held:true,pending:[entry('MANUAL_FIRST'),entry('MANUAL_SECOND')]},
        scheduled:[{...entry('SCHEDULE_DUE'),sendAt:new Date(Date.now()-1000).toISOString()}]};
      const start=fixture.data.calls.length;
      await fixture.openMentionChat('schedule-manual-pause',{composerState});
      await fixture.until(()=>fixture.data.calls.length===start+1);
      const due=fixture.data.calls[start].input;
      fixture.finish(start,'Scheduled');
      await fixture.until(()=>!YAAMChat.active().isRunning);
      await new Promise(resolve=>setTimeout(resolve,200));
      const paused={calls:fixture.data.calls.length-start,queue:fixture.queued(),pressed:document.getElementById('chat-queue-pause').getAttribute('aria-pressed')};
      fixture.click('#chat-queue-pause'); await fixture.until(()=>fixture.data.calls.length===start+2);
      fixture.finish(start+1,'First'); await fixture.until(()=>fixture.data.calls.length===start+3);
      fixture.finish(start+2,'Second'); await fixture.until(()=>!YAAMChat.active().isRunning);
      return {due,paused,inputs:fixture.data.calls.slice(start+1).map(call=>call.input),queue:fixture.queued()};
    })()`);
    assert.equal(result.due,'SCHEDULE_DUE');
    assert.deepEqual(result.paused,{calls:1,queue:['MANUAL_FIRST','MANUAL_SECOND'],pressed:'true'});
    assert.deepEqual(result.inputs,['MANUAL_FIRST','MANUAL_SECOND']); assert.deepEqual(result.queue,[]);
  });

  await test('subagent task memory survives native aliases and reaches the next request without tool logs', async () => {
    for (const theme of ['light', 'dark']) {
      const result = await page(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const id = 'subagent-memory-${theme}';
        fixture.data.chats[id] = {id, title:id, provider:'openai', model:'gpt-5.4', effort:'medium', kb:[], messages:[
          {role:'user', content:'Verificare il progetto.'},
          {role:'assistant', status:'complete', content:'Verifica precedente completata.', subagents:[
            {id:'old-child', title:'Controllare i file', titleSource:'reported', status:'completed',
              taskSummary:'Controllare i file allegati.', resultSummary:'Percorsi verificati.',
              output:'<<<YAAM_THINK>>>SECRET_REASONING<<<END_YAAM_THINK>>>'},
          ]},
        ]};
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
        const start = fixture.data.calls.length;
        fixture.enter('Continua il controllo.');
        await fixture.until(() => fixture.data.calls.length === start + 1);
        const first = fixture.data.calls[start].subagentSummaries;
        fixture.subagent(start, {id:'native-uuid', title:'Subagent', titleSource:'generic', status:'running'});
        fixture.subagent(start, {id:'native-uuid', aliases:['/root/verificare_test'], title:'Verificare i test', titleSource:'reported',
          taskSummary:'Eseguire i test pertinenti.', status:'running'});
        fixture.subagent(start, {id:'/root/verificare_test', aliases:['native-uuid'], title:'Subagent', titleSource:'generic',
          status:'completed', resultSummary:'Tutti i test pertinenti passano.', answerText:'Test completati.',
          output:'<<<YAAM_TOOL:exec>>>SECRET_TOOL_LOG<<<END_YAAM_TOOL>>>'});
        const labels = [...document.querySelectorAll('#chat-subagents .chat-subagent-label')].map(node => node.textContent);
        fixture.finish(start, 'Controllo concluso.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        const saved = JSON.parse(JSON.stringify(fixture.data.chats[id]));
        fixture.enter('Cosa avete concluso?');
        await fixture.until(() => fixture.data.calls.length === start + 2);
        const next = fixture.data.calls[start+1].subagentSummaries;
        fixture.finish(start+1, 'Tutti i controlli sono conclusi.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return {first, next, labels, saved};
      })()`);
      assert.deepEqual(result.labels, ['Controllare i file', 'Verificare i test']);
      assert.equal(result.first.length, 1);
      assert.equal(result.next.length, 2);
      assert.match(JSON.stringify(result.next), /Eseguire i test pertinenti/);
      assert.match(JSON.stringify(result.next), /Tutti i test pertinenti passano/);
      assert.doesNotMatch(JSON.stringify(result.next), /SECRET_|YAAM_TOOL|YAAM_THINK/);
      const child = result.saved.messages.at(-1).subagents[0];
      assert.equal(child.title, 'Verificare i test');
      assert.equal(child.taskSummary, 'Eseguire i test pertinenti.');
      assert.equal(child.resultSummary, 'Tutti i test pertinenti passano.');
      assert.ok(child.aliases.includes('/root/verificare_test'));
    }
  });

  for (const provider of ['openai', 'claude', 'grok', 'qwen', 'antigravity']) {
    await test('a child survives parent failure, panel closure and cache pressure · '+provider, async () => {
      const result = await page(`(async () => {
        const provider = ${JSON.stringify(provider)}, id = 'protected-child-' + provider;
        const settings = YAAM.getSettingsSync, realNow = Date.now, originalClose = YAAM.closeChatSession;
        const closes = [];
        let clockOffset = 0;
        Date.now = () => realNow() + clockOffset;
        YAAM.closeChatSession = async chatId => {closes.push(chatId); return {ok:true,stopped:true};};
        YAAM.getSettingsSync = () => ({...settings(), connectors:{openai:'connected', claude:'connected', grok:'connected', qwen:'connected', antigravity:'connected'}});
        const open = async chatId => {
          YAAMChat.show();
          await fixture.until(() => document.querySelector('[data-chat-id="'+chatId+'"] .chat-history-open'));
          fixture.click('[data-chat-id="'+chatId+'"] .chat-history-open');
          await fixture.until(() => YAAMChat.active()?.id === chatId && !document.getElementById('chat-model').disabled);
        };
        try {
          for (const chatId of [id, ...Array.from({length:7}, (_,i)=>id+'-cache-'+i)]) fixture.data.chats[chatId] = {
            id:chatId,title:chatId,provider,model:'gpt-5.4',effort:'medium',messages:[],kb:[]};
          await open(id);
          const pane = YAAMChat.active(), root = fixture.pane(id), first = fixture.data.calls.length;
          fixture.enter('Continua il lavoro del subagente.');
          await fixture.until(()=>fixture.data.calls.length===first+1);
          fixture.subagent(first,{id:'protected-native-'+provider,status:'running',nativeStatus:'running',title:'Verificare i file',titleSource:'reported'});
          // The main runner derives this session state from a running record
          // even if the parent reports an error or a premature idle marker.
          fixture.session(first,'background');
          fixture.finish(first,'',{ok:false,errorKey:'Execution failed.',detail:'Errore del padre.'});
          await fixture.until(()=>!pane.isRunning);
          const archiveProtected = !pane.canDeleteArchivedContinuation;
          const compactBlocked = document.getElementById('chat-YAAM-compact').disabled;
          await fixture.splitChat(id+'-cache-0',root,'right');
          root.querySelector('.chat-pane-close').click();
          await fixture.settle();
          clockOffset = 65000;
          for(let i=1;i<7;i++) await open(id+'-cache-'+i);
          await new Promise(resolve=>setTimeout(resolve,700));
          const protectedAfterPrune = !pane.canUnload;
          const originalSessionAlive = !closes.includes(id);
          fixture.subagent(first,{id:'protected-native-'+provider,status:'completed',nativeStatus:'completed',output:'Il subagente ha finito.'});
          await pane.save();
          await open(id);
          const samePane = YAAMChat.active()===pane;
          // A child waiting for the parent's verification still keeps the parent alive.
          const keptWhileWaiting = !pane.canUnload && !closes.includes(id);
          const stored = JSON.parse(JSON.stringify(fixture.data.chats[id]));
          fixture.session(first,'idle'); fixture.session(first,'closed');
          clockOffset += 11000;
          return {archiveProtected,compactBlocked,protectedAfterPrune,originalSessionAlive,samePane,keptWhileWaiting,
            released:pane.canUnload,child:stored.messages.flatMap(message=>message.subagents||[])[0],
            parentStatus:stored.messages[1].status};
        } finally {Date.now=realNow;YAAM.getSettingsSync=settings;YAAM.closeChatSession=originalClose;}
      })()`);
      for(const key of ['archiveProtected','compactBlocked','protectedAfterPrune','originalSessionAlive','samePane','keptWhileWaiting','released']) assert.equal(result[key],true,key);
      assert.equal(result.parentStatus,'error');
      // A child that ends its native work waits for the parent's verification:
      // only the parent can mark it completed.
      assert.equal(result.child.status,'waiting');
      assert.equal(result.child.nativeStatus,'completed');
      assert.equal(result.child.output,'Il subagente ha finito.');
    });

    await test('background command replies survive later turns, switching and reload without a subagent · '+provider, async () => {
      const result = await page(`(async () => {
        const provider = ${JSON.stringify(provider)}, id = 'background-command-' + provider, otherId = id + '-other';
        const settings = YAAM.getSettingsSync, realNow = Date.now;
        let clockOffset = 0;
        Date.now = () => realNow() + clockOffset;
        YAAM.getSettingsSync = () => ({...settings(), connectors:{openai:'connected', claude:'connected', grok:'connected', qwen:'connected', antigravity:'connected'}});
        const open = async chatId => {
          YAAMChat.show();
          await fixture.until(() => document.querySelector('[data-chat-id="'+chatId+'"] .chat-history-open'));
          fixture.click('[data-chat-id="'+chatId+'"] .chat-history-open');
          await fixture.until(() => YAAMChat.active()?.id === chatId && !document.getElementById('chat-model').disabled);
        };
        try {
          for (const chatId of [id, otherId]) fixture.data.chats[chatId] = {id:chatId, title:chatId, provider,
            model:'gpt-5.4', effort:'medium', messages:[], kb:[]};
          await open(id);
          const pane = YAAMChat.active(), first = fixture.data.calls.length;
          fixture.enter('Avvia un comando in background e comunicami il risultato.');
          await fixture.until(() => fixture.data.calls.length === first + 1);
          fixture.session(first, 'background');
          fixture.finish(first, 'Operazione avviata.');
          await fixture.until(() => !pane.isRunning);
          for (let turn = 1; turn <= 6; turn++) {
            fixture.enter('Messaggio successivo ' + turn);
            await fixture.until(() => fixture.data.calls.length === first + turn + 1);
            fixture.session(first + turn, 'background');
            fixture.finish(first + turn, 'Risposta successiva ' + turn);
            await fixture.until(() => !pane.isRunning);
          }
          clockOffset = 65000;
          const retained = !pane.canUnload;
          await open(otherId);
          fixture.emit(first, '\\nNotifica del comando ricevuta.', {late:true});
          // The provider still has to react after the underlying task finishes.
          clockOffset += 12000;
          fixture.emit(first, '\\nRisultato finale verificato.', {late:true});
          // A repeated result event must not duplicate the chunks already saved.
          fixture.finish(first, 'Operazione avviata.\\nNotifica del comando ricevuta.\\nRisultato finale verificato.');
          await pane.save();
          const otherUnchanged = fixture.data.chats[otherId].messages.length === 0;
          await open(id);
          await fixture.until(() => document.getElementById('chat-thread').textContent.includes('Risultato finale verificato.'));
          const visible = document.getElementById('chat-thread').textContent;
          for (let turn = 0; turn <= 6; turn++) fixture.session(first + turn, 'idle');
          for (let turn = 0; turn <= 6; turn++) fixture.session(first + turn, 'closed');
          fixture.emit(first, '\\nRisposta da scartare dopo chiusura.', {late:true});
          await pane.save();
          const saved = JSON.parse(JSON.stringify(fixture.data.chats[id]));
          const reloadId = id + '-reloaded';
          fixture.data.chats[reloadId] = {...saved, id:reloadId, title:reloadId};
          await open(reloadId);
          await fixture.until(() => document.getElementById('chat-thread').textContent.includes('Risultato finale verificato.'));
          return {retained, otherUnchanged, visible, saved,
            reloaded:document.getElementById('chat-thread').textContent};
        } finally { Date.now = realNow; YAAM.getSettingsSync = settings; }
      })()`);
      assert.equal(result.retained, true);
      assert.equal(result.otherUnchanged, true);
      assert.equal(result.saved.messages.length, 14);
      assert.equal(result.saved.messages.flatMap(message => message.subagents || []).length, 0);
      assert.equal(result.saved.messages[1].answerText, undefined);
      assert.equal(result.saved.messages[1].content,
        'Operazione avviata.\nNotifica del comando ricevuta.\nRisultato finale verificato.');
      assert.equal(result.saved.messages.at(-1).content, 'Risposta successiva 6');
      assert.ok(result.visible.includes('Risultato finale verificato.'));
      assert.ok(result.reloaded.includes('Risultato finale verificato.'));
      assert.ok(!JSON.stringify(result.saved).includes('da scartare'));
    });

    await test('background subagent results survive 60 seconds, later turns and chat switching · '+provider, async () => {
      const result = await page(`(async () => {
        const provider = ${JSON.stringify(provider)}, id = 'background-child-' + provider;
        const otherId = id + '-other';
        const settings = YAAM.getSettingsSync, realNow = Date.now;
        let clockOffset = 0;
        Date.now = () => realNow() + clockOffset;
        YAAM.getSettingsSync = () => ({...settings(), connectors:{openai:'connected', claude:'connected', grok:'connected', qwen:'connected', antigravity:'connected'}});
        const open = async chatId => {
          YAAMChat.show();
          await fixture.until(() => document.querySelector('[data-chat-id="'+chatId+'"] .chat-history-open'));
          fixture.click('[data-chat-id="'+chatId+'"] .chat-history-open');
          await fixture.until(() => YAAMChat.active()?.id === chatId && !document.getElementById('chat-model').disabled);
        };
        try {
          for (const chatId of [id, otherId]) fixture.data.chats[chatId] = {
            id:chatId, title:chatId, provider, model:'gpt-5.4', effort:'medium', messages:[], kb:[],
          };
          await open(id);
          const pane = YAAMChat.active(), first = fixture.data.calls.length;
          fixture.enter('Spawn a child that waits 60 seconds and greets me.');
          await fixture.until(() => fixture.data.calls.length === first + 1);
          fixture.subagent(first, {id:'greeting-'+provider, title:'Attendere e salutare', titleSource:'reported', status:'running'});
          // The host can report background state before the parent promise resolves.
          fixture.session(first, 'background');
          fixture.finish(first, 'Il subagente sta aspettando.');
          await fixture.until(() => !pane.isRunning);
          const compact = document.getElementById('chat-YAAM-compact');
          const compactDisabled = compact.disabled;
          compact.click();
          const compactDidNotRun = fixture.data.calls.length === first + 1;
          // Exceed the ordinary four-turn cache while the original child waits.
          for (let turn = 1; turn <= 6; turn++) {
            fixture.enter('Independent follow-up ' + turn);
            await fixture.until(() => fixture.data.calls.length === first + turn + 1);
            fixture.finish(first + turn, 'Follow-up complete ' + turn);
            await fixture.until(() => !pane.isRunning);
          }
          const last = first + 6;
          // A status arriving just after parent completion is also retained.
          fixture.subagent(last, {id:'second-'+provider, title:'Secondo saluto', titleSource:'reported', status:'running'});
          fixture.session(last, 'background');
          fixture.click('#chat-subagents .chat-subagent');
          await fixture.until(() => YAAMChat.active()?.id.startsWith('subchat-'));
          const waitingContinuation = YAAMChat.active();
          clockOffset = 65000;
          const protectedAfterMinute = !pane.canUnload;
          await open(otherId);
          fixture.subagent(first, {id:'greeting-'+provider, status:'completed', output:'Ciao dopo sessanta secondi!', answerText:'Ciao dopo sessanta secondi!'});
          fixture.subagent(last, {id:'second-'+provider, status:'completed', output:'Secondo saluto conservato.'});
          await fixture.until(() => fixture.data.chats[id]?.messages.some(message => message.subagents?.some(child => child.output === 'Ciao dopo sessanta secondi!')));
          await fixture.until(() => waitingContinuation.chat.messages.some(message => message.subagentSeed === 'result' && message.content === 'Ciao dopo sessanta secondi!'));
          // The native end leaves the child waiting for the parent's verification.
          const waitingContinuationUpdated = waitingContinuation.chat.subagentOrigin.status === 'waiting'
            && waitingContinuation.chat.subagentOrigin.nativeStatus === 'completed';
          await pane.save();
          const saved = JSON.parse(JSON.stringify(fixture.data.chats[id]));
          const otherUnchanged = fixture.data.chats[otherId].messages.length === 0;
          await open(id);
          const stillSamePane = YAAMChat.active() === pane;
          fixture.click('#chat-subagents .chat-subagent');
          await fixture.until(() => document.getElementById('chat-thread').textContent.includes('Ciao dopo sessanta secondi!'));
          const visibleGreeting = document.getElementById('chat-thread').textContent.includes('Ciao dopo sessanta secondi!');
          // Leaving a subagent view switches back to its parent asynchronously.
          fixture.click('.chat-subagent-back'); await fixture.until(()=>!YAAMChat.active()?.id?.startsWith('subchat-'));
          fixture.session(first, 'idle');
          fixture.session(last, 'closed');
          const compactReleased = !compact.disabled;
          clockOffset += 10001;
          const released = pane.canUnload;
          fixture.subagent(first, {id:'greeting-'+provider, status:'running', output:'Stale event after release'});
          const finalOutput = pane.chat.messages.find(message => message.subagents?.some(child => child.id === 'greeting-'+provider))
            .subagents.find(child => child.id === 'greeting-'+provider).output;
          const reloadId = id + '-reloaded';
          fixture.data.chats[reloadId] = {...saved, id:reloadId, title:reloadId};
          await open(reloadId);
          fixture.click('#chat-subagents .chat-subagent');
          await fixture.until(() => document.getElementById('chat-thread').textContent.includes('Ciao dopo sessanta secondi!'));
          const reloadedGreeting = document.getElementById('chat-thread').textContent.includes('Ciao dopo sessanta secondi!');
          fixture.click('.chat-subagent-back'); await fixture.until(()=>!YAAMChat.active()?.id?.startsWith('subchat-'));
          return {protectedAfterMinute, otherUnchanged, stillSamePane, visibleGreeting, released, finalOutput, reloadedGreeting,
            compactDisabled, compactDidNotRun, compactReleased, waitingContinuationUpdated,
            children:saved.messages.flatMap(message => message.subagents || [])};
        } finally { Date.now = realNow; YAAM.getSettingsSync = settings; }
      })()`);
      assert.equal(result.protectedAfterMinute, true);
      assert.equal(result.otherUnchanged, true);
      assert.equal(result.stillSamePane, true);
      assert.equal(result.visibleGreeting, true);
      assert.equal(result.reloadedGreeting, true);
      assert.equal(result.released, true);
      assert.equal(result.compactDisabled, true);
      assert.equal(result.compactDidNotRun, true);
      assert.equal(result.compactReleased, true);
      assert.equal(result.waitingContinuationUpdated, true);
      assert.equal(result.finalOutput, 'Ciao dopo sessanta secondi!');
      assert.deepEqual(result.children.map(child => [child.id, child.status, child.nativeStatus, child.output]), [
        ['greeting-'+provider, 'waiting', 'completed', 'Ciao dopo sessanta secondi!'],
        ['second-'+provider, 'waiting', 'completed', 'Secondo saluto conservato.'],
      ]);
    });

    await test('background subagent approvals remain actionable until the native session closes · '+provider, async () => {
      const result = await page(`(async () => {
        const provider = ${JSON.stringify(provider)}, id = 'background-approval-' + provider;
        const settings = YAAM.getSettingsSync, realNow = Date.now;
        let clockOffset = 0;
        Date.now = () => realNow() + clockOffset;
        YAAM.getSettingsSync = () => ({...settings(), connectors:{openai:'connected', claude:'connected', grok:'connected', qwen:'connected', antigravity:'connected'}});
        try {
          fixture.data.chats[id] = {id, title:id, provider, model:'gpt-5.4', effort:'medium', messages:[], kb:[]};
          YAAMChat.show();
          await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
          fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
          await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
          const pane = YAAMChat.active(), first = fixture.data.calls.length, responses = fixture.data.interactionResponses.length;
          fixture.enter('Start a child that needs approval.');
          await fixture.until(() => fixture.data.calls.length === first + 1);
          fixture.session(first, 'background');
          fixture.interaction(first, {id:'early-approval', kind:'permission', status:'pending', tool:'sleep', detail:'Wait for 60 seconds.'});
          fixture.finish(first, 'Child started.');
          await fixture.until(() => !pane.isRunning);
          const beforeClick = document.querySelector('[data-chat-interaction-action="allow"]');
          const preserved = !!beforeClick && !beforeClick.disabled;
          beforeClick?.click();
          await fixture.until(() => fixture.data.interactionResponses.length === responses + 1);
          await fixture.until(() => !document.querySelector('.chat-interaction'));
          clockOffset = 65000;
          const protectedContinuation = !pane.canDeleteArchivedContinuation;
          fixture.enter('Parent follow-up during the background child.');
          await fixture.until(() => fixture.data.calls.length === first + 2);
          fixture.interaction(first, {id:'late-question', kind:'question', status:'pending', questions:[
            {id:'greeting', header:'Greeting', question:'How should I greet you?', options:[]},
          ]});
          await fixture.until(() => document.querySelector('.chat-interaction-answer'));
          const input = document.querySelector('.chat-interaction-answer');
          input.value = 'Ciao'; input.dispatchEvent(new Event('input', {bubbles:true}));
          fixture.click('[data-chat-interaction-action="answer"]');
          await fixture.until(() => fixture.data.interactionResponses.length === responses + 2);
          await fixture.until(() => !document.querySelector('.chat-interaction'));
          fixture.interaction(first, {id:'closing-approval', kind:'permission', status:'pending', tool:'sleep'});
          const pendingButton = document.querySelector('[data-chat-interaction-action="allow"]');
          fixture.session(first, 'closed');
          pendingButton.click();
          fixture.interaction(first, {id:'stale-approval', kind:'permission', status:'pending', tool:'sleep'});
          const cleared = !document.querySelector('.chat-interaction');
          fixture.finish(first + 1, 'Parent follow-up complete.');
          await fixture.until(() => !pane.isRunning);
          const releasedContinuation = pane.canDeleteArchivedContinuation;
          return {preserved, protectedContinuation, cleared, releasedContinuation,
            responses:fixture.data.interactionResponses.slice(responses), requestId:fixture.data.calls[first].requestId};
        } finally { Date.now = realNow; YAAM.getSettingsSync = settings; }
      })()`);
      assert.equal(result.preserved, true);
      assert.equal(result.protectedContinuation, true);
      assert.equal(result.cleared, true);
      assert.equal(result.releasedContinuation, true);
      assert.deepEqual(result.responses, [
        {requestId:result.requestId, interactionId:'early-approval', decision:'allow'},
        {requestId:result.requestId, interactionId:'late-question', decision:'allow', answers:{greeting:['Ciao']}},
      ]);
    });
  }

  await test('late parent greetings persist once through result and save races, idle and native session closure', async () => {
    const result = await page(`(async () => {
      const id = 'background-parent-greeting', originalSave = YAAM.saveChat, realNow = Date.now;
      let clockOffset = 0, releaseSave, held = false;
      Date.now = () => realNow() + clockOffset;
      try {
        fixture.data.chats[id] = {id, title:id, provider:'openai', model:'gpt-5.4', effort:'medium', messages:[], kb:[]};
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
        const pane = YAAMChat.active(), first = fixture.data.calls.length;
        fixture.enter('Start a child and tell me when it has greeted me.');
        await fixture.until(() => fixture.data.calls.length === first + 1);
        YAAM.saveChat = async chat => {
          const snapshot = JSON.parse(JSON.stringify(chat));
          if (chat.id === id && snapshot.messages.at(-1)?.status === 'complete' && !held) {
            held = true; await new Promise(resolve => { releaseSave = resolve; });
          }
          return originalSave(snapshot);
        };
        fixture.session(first, 'background');
        fixture.finish(first, 'Parent started.');
        fixture.emit(first, '\\nEarly autonomous reply.', {late:true});
        await fixture.until(() => held);
        clockOffset = 65000;
        fixture.emit(first, '\\n<<<YAAM_TOOL:sleep>>>Waited for 60 seconds<<<END_YAAM_TOOL>>>\\nCiao dopo sessanta secondi!', {late:true});
        releaseSave();
        await fixture.until(() => !pane.isRunning);
        await pane.save();
        fixture.session(first, 'idle');
        fixture.emit(first, '\\nThe child has finished.', {late:true});
        await fixture.until(() => document.getElementById('chat-thread').textContent.includes('The child has finished.'));
        fixture.session(first, 'closed');
        fixture.emit(first, '\\nMust never appear after closure.', {late:true});
        await pane.save();
        const saved = JSON.parse(JSON.stringify(fixture.data.chats[id]));
        const visible = document.getElementById('chat-thread').textContent;
        return {content:saved.messages.at(-1).content, answerText:saved.messages.at(-1).answerText,
          messageCount:saved.messages.length, visible};
      } finally { Date.now = realNow; YAAM.saveChat = originalSave; releaseSave?.(); }
    })()`);
    assert.equal(result.messageCount, 2);
    assert.equal(result.answerText, undefined);
    for (const phrase of ['Parent started.', 'Early autonomous reply.', 'Ciao dopo sessanta secondi!', 'The child has finished.']) {
      assert.equal(result.content.split(phrase).length - 1, 1, phrase);
      assert.ok(result.visible.includes(phrase), phrase);
    }
    assert.ok(result.content.includes('<<<YAAM_TOOL:sleep>>>'));
    assert.ok(!result.visible.includes('<<<YAAM_TOOL'));
    assert.ok(!result.content.includes('Must never appear'));
  });

  await test('Stop rejects queued late command output before native session closure', async () => {
    const result = await page(`(async () => {
      const id = 'background-command-stop', originalClose = YAAM.closeChatSession;
      let release;
      const closes = [];
      YAAM.closeChatSession = chatId => { closes.push(chatId); return new Promise(resolve => { release = resolve; }); };
      try {
        fixture.data.chats[id] = {id, title:id, provider:'openai', model:'gpt-5.4', effort:'medium', messages:[], kb:[]};
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
        const pane = YAAMChat.active(), first = fixture.data.calls.length;
        fixture.enter('Avvia un comando in background.');
        await fixture.until(() => fixture.data.calls.length === first + 1);
        fixture.session(first, 'background'); fixture.finish(first, 'Comando avviato.');
        await fixture.until(() => !pane.isRunning);
        fixture.click('#chat-send');
        await fixture.until(() => closes.length === 1);
        fixture.emit(first, ' Risposta tardiva durante Stop.', {late:true});
        fixture.session(first, 'closed'); release({ok:true, stopped:true});
        await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
        fixture.emit(first, ' Risposta tardiva dopo Stop.', {late:true});
        await pane.save();
        return {closes, messages:fixture.data.chats[id].messages};
      } finally { release?.({ok:true}); YAAM.closeChatSession = originalClose; }
    })()`);
    assert.deepEqual(result.closes, ['background-command-stop']);
    assert.equal(result.messages[1].content, 'Comando avviato.');
  });

  await test('legacy Qwen naming receipts stay out of reopened subagent replies without inventing a greeting', async () => {
    const result = await page(`(async () => {
      const id = 'legacy-qwen-naming-receipt';
      const ack = JSON.stringify({accepted:true,matched:true,pending:false,agentId:'child-id',title:'Attesa'});
      const summary = 'Attesa verificata, saluto non inviato.';
      fixture.data.chats[id] = {id, title:id, provider:'qwen', model:'gpt-5.4', effort:'medium', kb:[], messages:[
        {role:'user',content:'Attendi e saluta.'},
        {role:'assistant',status:'complete',content:'Incarico terminato.',subagents:[
          {id:'spawn-call', aliases:['child-id'], title:'Attesa', titleSource:'reported', status:'completed',
            output:ack+'\\n'+ack, answerText:ack+'\\n'+ack, resultSummary:summary},
        ]},
      ]};
      const parentSeed = fixture.data.chats[id], legacyAgent = parentSeed.messages[1].subagents[0];
      const continuationId = await YAAMSubagentConversation.identity(id, legacyAgent.id);
      const oldContinuation = YAAMSubagentConversation.seed(parentSeed, legacyAgent, continuationId, YAAMLlmOutput.answerText);
      const oldResult = oldContinuation.messages.find(message => message.subagentSeed === 'result');
      oldResult.content = ack+'\\n'+ack;
      oldResult.answerText = ack+'\\n'+ack+'\\n\\n[YAAM subagent context]\\n'+JSON.stringify({id:legacyAgent.id,result:ack});
      oldContinuation.messages.push({role:'user',content:'Conserva questa mia continuazione.'},
        {role:'assistant',content:'Continuazione conservata.',answerText:'Continuazione conservata.',status:'complete',provider:'qwen'});
      fixture.data.chats[continuationId] = oldContinuation;
      YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      // Reading a saved Qwen reply must also work with Qwen disconnected.
      await fixture.until(() => YAAMChat.active()?.id === id && document.querySelector('#chat-subagents .chat-subagent'));
      const parent = YAAMChat.active();
      fixture.click('#chat-subagents .chat-subagent');
      await fixture.until(() => !!document.querySelector('.chat-subagent-banner'));
      const visible = document.getElementById('chat-thread').textContent;
      await YAAMChat.active().save();
      await parent.save();
      const saved = fixture.data.chats[id].messages[1].subagents[0];
      const continuation = JSON.parse(JSON.stringify(fixture.data.chats[continuationId]));
      fixture.click('.chat-subagent-back'); await fixture.until(()=>!YAAMChat.active()?.id?.startsWith('subchat-'));
      return {visible, saved, continuation};
    })()`);
    assert.ok(!result.visible.includes('accepted'));
    assert.ok(!result.visible.includes('matched'));
    assert.ok(!result.visible.includes('pending'));
    assert.ok(!result.visible.includes('Ciao'));
    assert.equal(result.saved.output || '', '');
    assert.equal(result.saved.answerText || '', '');
    assert.equal(result.saved.resultSummary, 'Attesa verificata, saluto non inviato.');
    assert.ok(!JSON.stringify(result.continuation.messages.find(message => message.subagentSeed === 'result')).includes('accepted'));
    assert.deepEqual(result.continuation.messages.filter(message => !message.subagentSeed).map(message => message.content),
      ['Conserva questa mia continuazione.', 'Continuazione conservata.']);
  });

  await test('background subagent Stop closes the session, keeps drafts and remains visible with collapsed input', async () => {
    const result = await page(`(async () => {
      const id = 'background-child-stop', oldClose = YAAM.closeChatSession, realNow = Date.now;
      let clockOffset = 0, finishClose;
      const closes = [];
      Date.now = () => realNow() + clockOffset;
      YAAM.closeChatSession = chatId => {
        // Eviction of an unrelated parked pane also closes its session.
        if (chatId !== id) return oldClose?.(chatId) ?? Promise.resolve({ok:true});
        closes.push(chatId);
        return new Promise(resolve => { finishClose = resolve; });
      };
      try {
        fixture.data.chats[id] = {id, title:id, provider:'openai', model:'gpt-5.4', effort:'medium', messages:[], kb:[]};
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
        const pane = YAAMChat.active(), first = fixture.data.calls.length, responses = fixture.data.interactionResponses.length;
        fixture.enter('Start a background child.');
        await fixture.until(() => fixture.data.calls.length === first + 1);
        fixture.subagent(first, {id:'stop-child', title:'Attendere', titleSource:'reported', status:'running'});
        fixture.session(first, 'background');
        fixture.finish(first, 'Child started.');
        await fixture.until(() => !pane.isRunning);
        const send = document.getElementById('chat-send');
        const emptyShowsStop = send.classList.contains('is-stop') && !send.disabled;
        fixture.input('Follow-up while the child is waiting.');
        await fixture.until(() => !send.classList.contains('is-stop') && !send.disabled);
        const draftShowsSend = !send.classList.contains('is-stop') && !send.disabled;
        send.click();
        await fixture.until(() => fixture.data.calls.length === first + 2);
        fixture.session(first + 1, 'background');
        fixture.finish(first + 1, 'Follow-up received.');
        await fixture.until(() => !pane.isRunning);
        fixture.input('Keep this unsent draft.');
        fixture.click('#chat-composer-collapse');
        const collapsedShowsStop = send.classList.contains('is-stop') && send.checkVisibility();
        fixture.interaction(first, {id:'stop-background-approval', kind:'permission', status:'pending', tool:'sleep'});
        const staleAllow = document.querySelector('[data-chat-interaction-action="allow"]');
        send.click();
        await fixture.until(() => closes.length === 1);
        const stoppingDisabled = send.disabled && staleAllow.disabled;
        staleAllow.click();
        fixture.subagent(first, {id:'stop-child', status:'failed', failureReason:'Execution stopped before the subagent reported completion.'});
        fixture.session(first, 'closed'); fixture.session(first + 1, 'closed');
        finishClose({ok:true, stopped:true});
        await fixture.until(() => !send.classList.contains('is-stop'));
        staleAllow.click();
        const noPending = !document.querySelector('.chat-interaction');
        clockOffset = 11000;
        const released = pane.canUnload;
        fixture.click('#chat-composer-restore');
        const draft = document.getElementById('chat-input').value;
        await pane.save();
        const child = fixture.data.chats[id].messages.flatMap(message => message.subagents || []).find(item => item.id === 'stop-child');
        return {emptyShowsStop, draftShowsSend, collapsedShowsStop, stoppingDisabled, noPending, released, draft, closes,
          responses:fixture.data.interactionResponses.length - responses, child};
      } finally { finishClose?.({ok:true}); Date.now = realNow; YAAM.closeChatSession = oldClose; }
    })()`);
    assert.equal(result.emptyShowsStop, true);
    assert.equal(result.draftShowsSend, true);
    assert.equal(result.collapsedShowsStop, true);
    assert.equal(result.stoppingDisabled, true);
    assert.equal(result.noPending, true);
    assert.equal(result.released, true);
    assert.equal(result.draft, 'Keep this unsent draft.');
    assert.deepEqual(result.closes, ['background-child-stop']);
    assert.equal(result.responses, 0);
    assert.equal(result.child.status, 'failed');
    assert.match(result.child.failureReason, /Execution stopped/);
  });

  await test('failed subagent reasons are visible, survive JSON reopening, and reach the next request for every provider', async () => {
    for (const provider of ['openai', 'claude', 'grok']) for (const theme of ['light', 'dark']) {
      const result = await page(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const provider = ${JSON.stringify(provider)}, id = 'subagent-failure-' + provider + '-${theme}';
        const settings = YAAM.getSettingsSync;
        YAAM.getSettingsSync = () => ({...settings(), connectors:{openai:'connected', claude:'connected', grok:'connected'}});
        const reason = 'Provider ' + provider + ': PermissionError: /offline/report.pdf';
        const open = async chatId => {
          YAAMChat.show();
          await fixture.until(() => document.querySelector('[data-chat-id="'+chatId+'"] .chat-history-open'));
          fixture.click('[data-chat-id="'+chatId+'"] .chat-history-open');
          await fixture.until(() => YAAMChat.active()?.id === chatId && !document.getElementById('chat-model').disabled);
        };
        fixture.data.chats[id] = {id, title:id, provider, model:'gpt-5.4', effort:'medium', kb:[], messages:[
          {role:'user', content:'Verificare il report.'},
          {role:'assistant', content:'Il controllo è fallito.', status:'complete', subagents:[
            {id:'failure-child-'+provider+'-${theme}', title:'Verificare il report', titleSource:'reported', status:'failed',
              taskSummary:'Leggere il report allegato.', failureReason:reason, output:'Ultimo testo del subagente.'},
          ]},
        ]};
        await open(id);
        fixture.click('#chat-subagents .chat-subagent');
        await fixture.until(() => !!document.querySelector('.chat-subagent-failure'));
        const box = document.querySelector('.chat-subagent-failure'), bubble = document.querySelector('#chat-thread .chat-bubble-assistant');
        const initial = {title:box.querySelector('.chat-subagent-failure-title')?.textContent,
          reason:box.querySelector('.chat-subagent-failure-detail')?.textContent, visible:box.checkVisibility(),
          beforeOutput:!!bubble && Boolean(box.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING)};
        fixture.click('.chat-subagent-back'); await fixture.until(()=>!YAAMChat.active()?.id?.startsWith('subchat-'));
        const first = fixture.data.calls.length;
        fixture.enter('Riprendi dal motivo del fallimento.');
        await fixture.until(() => fixture.data.calls.length === first + 1);
        const request = fixture.data.calls[first];
        fixture.finish(first, 'Causa ricevuta.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        await YAAMChat.flushPendingState();
        const saved = JSON.parse(JSON.stringify(fixture.data.chats[id]));
        // A new ID forces a fresh renderer load from serialized JSON instead of
        // reopening the already-cached pane.
        const reloadId = id + '-reloaded';
        fixture.data.chats[reloadId] = {...saved, id:reloadId, title:reloadId};
        await open(reloadId);
        fixture.click('#chat-subagents .chat-subagent');
        await fixture.until(() => !!document.querySelector('.chat-subagent-failure-detail'));
        const reloaded = document.querySelector('.chat-subagent-failure-detail').textContent;
        fixture.click('.chat-subagent-back'); await fixture.until(()=>!YAAMChat.active()?.id?.startsWith('subchat-'));
        fixture.enter('Ricorda il fallimento dopo la riapertura.');
        await fixture.until(() => fixture.data.calls.length === first + 2);
        const next = fixture.data.calls[first + 1].subagentSummaries;
        fixture.finish(first + 1, 'Causa conservata.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        YAAM.getSettingsSync = settings;
        return {initial, reason, saved, request, reloaded, next};
      })()`);
      assert.equal(result.initial.visible, true, provider + ' ' + theme);
      assert.ok(result.initial.title);
      assert.equal(result.initial.reason, result.reason);
      assert.equal(result.initial.beforeOutput, true);
      assert.equal(result.request.provider, provider);
      assert.equal(result.request.subagentSummaries[0].failureReason, result.reason);
      assert.equal(result.request.subagentSummaries[0].result, undefined);
      assert.equal(result.saved.messages[1].subagents[0].failureReason, result.reason);
      assert.equal(result.reloaded, result.reason);
      assert.equal(result.next[0].failureReason, result.reason);
    }
  });

  await test('failed subagent reasons update after late diagnostics and disappear on restart or success', async () => {
    for (const provider of ['openai', 'claude', 'grok']) {
      const result = await page(`(async () => {
        const provider = ${JSON.stringify(provider)}, id = 'subagent-failure-live-' + provider;
        const settings = YAAM.getSettingsSync;
        YAAM.getSettingsSync = () => ({...settings(), connectors:{openai:'connected', claude:'connected', grok:'connected'}});
        fixture.data.chats[id] = {id, title:id, provider, model:'gpt-5.4', effort:'medium', messages:[], kb:[]};
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
        const start = fixture.data.calls.length;
        fixture.enter('Esegui il controllo.');
        await fixture.until(() => fixture.data.calls.length === start + 1);
        const child = {id:'live-failure-'+provider, title:'Verificare il caricamento', titleSource:'reported', input:'Controllare il caricamento.'};
        fixture.subagent(start, {...child, status:'running'});
        fixture.click('#chat-subagents .chat-subagent');
        fixture.subagent(start, {...child, status:'failed', failureReason:'[Failure reason not captured by the provider]'});
        await fixture.until(() => !!document.querySelector('.chat-subagent-failure-detail'));
        const missing = document.querySelector('.chat-subagent-failure-detail').textContent;
        const reason = 'ConnectionError: diagnostic arrived after failure';
        fixture.subagent(start, {...child, status:'failed', failureReason:reason});
        await fixture.until(() => document.querySelector('.chat-subagent-failure-detail')?.textContent === reason);
        const updated = document.querySelector('.chat-subagent-failure-detail').textContent;
        fixture.subagent(start, {...child, status:'running'});
        await fixture.until(() => !document.querySelector('.chat-subagent-failure'));
        const restarted = !document.querySelector('.chat-subagent-failure');
        fixture.subagent(start, {...child, status:'completed', output:'Caricamento verificato.'});
        await fixture.settle();
        const completed = !document.querySelector('.chat-subagent-failure');
        fixture.subagent(start, {...child, status:'running'});
        fixture.subagent(start, {...child, status:'failed', failureReason:'[Failure reason not captured by the provider]'});
        fixture.subagent(start, {...child, status:'failed', output:'<<<YAAM_TOOL:Error · Provider>>>Late diagnostic: quota exceeded<<<END_YAAM_TOOL>>>'});
        await fixture.until(() => /quota exceeded/.test(document.querySelector('.chat-subagent-failure-detail')?.textContent || ''));
        const recovered = document.querySelector('.chat-subagent-failure-detail').textContent;
        fixture.click('.chat-subagent-back'); await fixture.until(()=>!YAAMChat.active()?.id?.startsWith('subchat-'));
        fixture.finish(start, 'Il subagente è fallito.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        fixture.enter('Qual è il motivo?');
        await fixture.until(() => fixture.data.calls.length === start + 2);
        const next = fixture.data.calls[start + 1].subagentSummaries;
        fixture.finish(start + 1, 'Quota esaurita.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        YAAM.getSettingsSync = settings;
        return {missing, updated, reason, restarted, completed, recovered, next};
      })()`);
      assert.match(result.missing, /not captured|not provide|not supply|unavailable|non.*(?:acquisit|fornit|disponib)/i);
      assert.equal(result.updated, result.reason);
      assert.equal(result.restarted, true);
      assert.equal(result.completed, true);
      assert.match(result.recovered, /Late diagnostic: quota exceeded/);
      assert.match(result.next[0].failureReason, /Late diagnostic: quota exceeded/);
      assert.doesNotMatch(result.next[0].failureReason, /not captured|Caricamento verificato/);
    }
  });

  await test('subagent failure feedback is concise with collapsed accessible technical details', async () => {
    for (const theme of ['light', 'dark']) {
      const result = await page(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const reason = 'Parent turn ended before this subagent reported completion. failing tests: AssertionError [ERR_ASSERTION] ' +
          'at TestContext (/code/preview.test.js:50:10) actual: outputs, tmp; expected: chats. '.repeat(80);
        const wrapper = document.createElement('div');
        wrapper.style.cssText='position:fixed;z-index:10000;left:0;top:0;width:320px;padding:8px;box-sizing:border-box';
        const box = YAAMSubagentFeedback.render(reason, {resolved:true});
        wrapper.append(box); document.body.append(wrapper);
        await fixture.settle();
        const details = box.querySelector('details'), pre = box.querySelector('pre');
        const before = {height:box.getBoundingClientRect().height, text:box.querySelector('.chat-subagent-failure-summary').textContent,
          open:details.open, detailVisible:pre.checkVisibility({contentVisibilityAuto:true,visibilityProperty:true}),
          title:box.querySelector('.chat-subagent-failure-title').textContent, overflow:box.scrollWidth > box.clientWidth + 1};
        details.querySelector('summary').click(); await fixture.settle();
        const after = {open:details.open, text:pre.textContent, height:pre.getBoundingClientRect().height,
          scrollable:pre.scrollHeight > pre.clientHeight, overflow:box.scrollWidth > box.clientWidth + 1};
        wrapper.remove(); return {before,after,reason};
      })()`);
      assert.ok(result.before.height < 180);
      assert.ok(result.before.text.length < 180);
      assert.match(result.before.text, /parent turn ended/);
      assert.equal(result.before.open, false);
      assert.equal(result.before.detailVisible, false);
      assert.equal(result.before.title, 'Previous execution failure');
      assert.equal(result.before.overflow, false);
      assert.equal(result.after.open, true);
      assert.equal(result.after.text, result.reason.trim());
      assert.ok(result.after.height <= 210);
      assert.equal(result.after.scrollable, true);
      assert.equal(result.after.overflow, false);
    }
  });

  await test('failed subagent reasons recover legacy errors and render long hostile text safely in narrow panes', async () => {
    for (const theme of ['light', 'dark']) {
      const result = await page(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const id = 'subagent-failure-legacy-${theme}';
        const malicious = '<img src=x onerror="window.failureMarkupExecuted=true">';
        const longReason = 'Discarded prefix. '.repeat(400) + 'X'.repeat(1700) + ' FINAL_ERROR ' + malicious;
        fixture.data.chats[id] = {id, title:id, provider:'openai', model:'gpt-5.4', effort:'medium', messages:[
          {role:'user', content:'Controllare la preview.'},
          {role:'assistant', status:'complete', content:'Verifica interrotta.', subagents:[
            {id:'legacy-failure-${theme}', title:'Verificare la preview', status:'failed', input:'Verificare la preview.',
              output:'<<<YAAM_THINK>>>SECRET_REASONING<<<END_YAAM_THINK>>>' +
                '<<<YAAM_TOOL:Shell>>>SECRET_COMMAND<<<END_YAAM_TOOL>>>' +
                '<<<YAAM_TOOL:Error · Shell>>>Traceback: LEGACY_FILE_NOT_FOUND<<<END_YAAM_TOOL>>>'},
            {id:'long-failure-${theme}', title:'Caricare il documento', status:'failed', failureReason:longReason},
            {id:'unknown-failure-${theme}', title:'Controllare la rete', status:'failed'},
          ]},
        ]};
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
        const pane = document.getElementById('chat-thread').closest('.chat-pane');
        const previousStyle = pane.getAttribute('style');
        pane.style.cssText += ';width:320px;min-width:320px;max-width:320px;flex:0 0 320px';
        fixture.click('#chat-subagents .chat-subagent');
        await fixture.until(() => !!document.querySelector('.chat-subagent-failure-detail'));
        const legacy = document.querySelector('.chat-subagent-failure-detail').textContent;
        if (YAAMChat.active()?.id !== id) {
          fixture.click('.chat-subagent-back');
          await fixture.until(() => YAAMChat.active()?.id === id);
        }
        document.querySelectorAll('#chat-subagents .chat-subagent')[1].click();
        await fixture.until(() => document.querySelector('.chat-subagent-failure-detail')?.textContent.includes('FINAL_ERROR'));
        const longPane = document.getElementById('chat-thread').closest('.chat-pane');
        const longStyle = longPane.getAttribute('style');
        longPane.style.cssText += ';width:320px;min-width:320px;max-width:320px;flex:0 0 320px';
        const box = document.querySelector('.chat-subagent-failure'), detail = box.querySelector('.chat-subagent-failure-detail');
        const outer = box.getBoundingClientRect(), bounds = longPane.getBoundingClientRect();
        const long = {text:detail.textContent, containsMarkup:!!detail.querySelector('img,script'),
          executed:!!window.failureMarkupExecuted, overflow:box.scrollWidth > box.clientWidth + 1,
          within:outer.left >= bounds.left - 1 && outer.right <= bounds.right + 1, width:bounds.width};
        if (longStyle === null) longPane.removeAttribute('style'); else longPane.setAttribute('style', longStyle);
        if (YAAMChat.active()?.id !== id) {
          fixture.click('.chat-subagent-back');
          await fixture.until(() => YAAMChat.active()?.id === id);
        }
        document.querySelectorAll('#chat-subagents .chat-subagent')[2].click();
        await fixture.until(() => /not captured|not provide|not supply|unavailable|non.*(?:acquisit|fornit|disponib)/i.test(document.querySelector('.chat-subagent-failure-detail')?.textContent || ''));
        const missing = document.querySelector('.chat-subagent-failure-detail')?.textContent;
        fixture.click('.chat-subagent-back');
        await fixture.until(() => YAAMChat.active()?.id === id);
        if (previousStyle === null) pane.removeAttribute('style'); else pane.setAttribute('style', previousStyle);
        const start = fixture.data.calls.length;
        fixture.enter('Riepiloga i tre problemi.');
        await fixture.until(() => fixture.data.calls.length === start + 1);
        const next = fixture.data.calls[start].subagentSummaries;
        fixture.finish(start, 'Problemi ricevuti.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return {legacy, long, missing, next};
      })()`);
      assert.match(result.legacy, /Traceback: LEGACY_FILE_NOT_FOUND/);
      assert.doesNotMatch(result.legacy, /SECRET_|YAAM_TOOL|YAAM_THINK/);
      assert.match(result.long.text, /FINAL_ERROR/);
      assert.ok(result.long.text.length <= 1600, 'diagnostic tail stays bounded');
      assert.doesNotMatch(result.long.text, /Discarded prefix/);
      assert.equal(result.long.containsMarkup, false);
      assert.equal(result.long.executed, false);
      assert.equal(result.long.overflow, false);
      assert.equal(result.long.within, true);
      assert.equal(result.long.width, 320);
      assert.match(result.missing, /not captured|not provide|not supply|unavailable|non.*(?:acquisit|fornit|disponib)/i);
      assert.match(result.next[0].failureReason, /LEGACY_FILE_NOT_FOUND/);
      assert.match(result.next[1].failureReason, /FINAL_ERROR/);
      assert.ok(result.next[1].failureReason.length <= 1600);
      assert.ok(result.next[2].failureReason);
      assert.doesNotMatch(JSON.stringify(result.next), /SECRET_|YAAM_TOOL|YAAM_THINK/);
    }
  });

  await test('a restored unfinished subagent never enters memory as a completed success', async () => {
    const result = await page(`(async () => {
      const id='subagent-interrupted-memory';
      fixture.data.chats[id]={id,title:id,provider:'openai',model:'gpt-5.4',effort:'medium',kb:[],messages:[
        {role:'user',content:'Controlla i dati.'},
        {role:'assistant',status:'running',content:'Controllo avviato.',subagents:[
          {id:'unfinished-child',title:'Controllare i dati',titleSource:'reported',status:'running',
            taskSummary:'Controllare tutti i dati.',resultSummary:'ESITO_NON_CONFERMATO',output:'Output parziale.'},
        ]},
      ]};
      YAAMChat.show();await fixture.until(()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      await fixture.until(()=>YAAMChat.active()?.id===id&&!document.getElementById('chat-model').disabled);
      const status=YAAMChat.active().chat.messages[1].subagents[0].status,index=fixture.data.calls.length;
      fixture.enter('Riprendi il controllo.');await fixture.until(()=>fixture.data.calls.length===index+1);
      const memory=fixture.data.calls[index].subagentSummaries;
      fixture.finish(index,'Controllo ripreso.');await fixture.until(()=>!YAAMChat.active().isRunning);
      return{status,memory};
    })()`);
    assert.equal(result.status,'failed');assert.equal(result.memory[0].status,'failed');
    assert.equal(result.memory[0].result,undefined);
    assert.doesNotMatch(JSON.stringify(result.memory),/ESITO_NON_CONFERMATO/);
  });

  await test('root parent records stay hidden across live updates and reopening while real children remain visible', async () => {
    for (const theme of ['light', 'dark']) {
      const result = await page(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const id = 'subagent-root-${theme}';
        fixture.data.chats[id] = {id, title:id, provider:'openai', model:'gpt-5.4', effort:'medium', kb:[], messages:[
          {role:'user', content:'Verificare il progetto.'},
          {role:'assistant', status:'complete', content:'Risposta principale precedente.', subagents:[
            {id:'legacy-parent', aliases:['/root'], title:'root', type:'subAgentActivity', titleSource:'nickname',
              status:'failed', input:'', output:''},
            {id:'actual-child', aliases:['/root/layout'], title:'Verificare il layout', titleSource:'reported',
              status:'completed', output:'Layout verificato.'},
            {id:'nested-child', aliases:['/root/layout/margini'], title:'Controllare i margini', titleSource:'reported',
              status:'completed', output:'Margini verificati.'},
            {id:'named-root', aliases:['/root/root'], title:'root', titleSource:'reported',
              status:'completed', output:'Risultato di un vero subagente.'},
          ]},
        ]};
        const labels = () => [...document.querySelectorAll('#chat-subagents .chat-subagent-label')].map(node => node.textContent);
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && !document.getElementById('chat-model').disabled);
        const initial = labels();
        const start = fixture.data.calls.length;
        fixture.enter('Continua la verifica.');
        await fixture.until(() => fixture.data.calls.length === start + 1);
        fixture.subagent(start, {id:'live-parent', title:'Subagent', status:'running'});
        await fixture.until(() => labels().length === 4);
        document.querySelectorAll('#chat-subagents .chat-subagent')[3].click();
        await fixture.until(() => !!document.querySelector('.chat-subagent-banner'));
        fixture.subagent(start, {id:'live-parent', aliases:['/root'], title:'root', type:'subAgentActivity', status:'running'});
        // The chip opened a continuation chat; its parent now hides the root record.
        fixture.click('.chat-subagent-back');
        await fixture.until(() => YAAMChat.active()?.id === id && labels().length === 3 && !document.querySelector('.chat-subagent-banner'));
        const afterParent = labels();
        fixture.subagent(start, {id:'new-child', aliases:['/root/verifica'], title:'Verificare le anteprime',
          titleSource:'reported', status:'completed', output:'Anteprime verificate.'});
        const live = labels();
        fixture.finish(start, 'Verifica conclusa.');
        await fixture.until(() => !YAAMChat.active().isRunning);
        await YAAMChat.flushPendingState();
        const saved = JSON.parse(JSON.stringify(fixture.data.chats[id]));
        fixture.click('#chat-new');
        await fixture.settle();
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && labels().length === 4);
        const reopened = labels();
        document.querySelectorAll('#chat-subagents .chat-subagent')[2].click();
        await fixture.until(() => YAAMChat.active()?.id?.startsWith('subchat-') && document.querySelector('#chat-thread .chat-bubble-assistant')?.textContent);
        const realRootOutput = document.querySelector('#chat-thread .chat-bubble-assistant')?.textContent;
        fixture.click('.chat-subagent-back'); await fixture.until(()=>!YAAMChat.active()?.id?.startsWith('subchat-'));
        return {initial, afterParent, live, saved, reopened, realRootOutput};
      })()`);
      const expected = ['Verificare il layout', 'Controllare i margini', 'root'];
      assert.deepEqual(result.initial, expected);
      assert.deepEqual(result.afterParent, expected);
      assert.deepEqual(result.live, [...expected, 'Verificare le anteprime']);
      assert.deepEqual(result.reopened, result.live);
      assert.equal(result.realRootOutput, 'Risultato di un vero subagente.');
      assert.equal(result.saved.messages[1].subagents[0].id, 'legacy-parent', 'history remains intact on disk');
      assert.deepEqual(result.saved.messages.at(-1).subagents.map(item => item.id), ['new-child']);
    }
  });

  await test('subagent names stay distinct and consistent through live aliases and chat reopening', async () => {
    const result = await page(`(async () => {
      const id = 'chat-subagent-names-fixture';
      const seed = { id, title:'Synthetic subagent names', provider:'openai', model:'gpt-5.4', effort:'medium', messages:[
        {role:'user',content:'Synthetic historical subagents'},
        ...[1,2,3].map(number => ({role:'assistant',content:'Synthetic parent reply '+number,status:'complete',subagents:[
          {id:'legacy-worker-'+number,title:'Subagent',status:'completed',input:'Synthetic task '+number,output:'Synthetic result '+number},
        ]})),
      ] };
      fixture.data.chats[id] = JSON.parse(JSON.stringify(seed));
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      // The chips belong to the parent chat; opening one shows that subagent in
      // its own continuation chat, whose banner carries the heading and status.
      const parent = () => YAAMChat.forConversation(id);
      const chips = () => [...(parent()?.root.querySelector('[data-chat-field="chat-subagents"]')?.querySelectorAll('.chat-subagent') || [])];
      const view = () => YAAMChat.active()?.chat?.subagentOrigin ? YAAMChat.active().root : null;
      const open = async index => { chips()[index].click(); await fixture.until(() => view()?.querySelector('.chat-subagent-heading')); };
      const back = async () => { view().querySelector('.chat-subagent-back').click(); await fixture.until(() => YAAMChat.active()?.id === id); };
      await fixture.until(() => YAAMChat.active()?.id === id && chips().length === 3);
      const snapshot = () => ({
        labels:chips().map(node => node.querySelector('.chat-subagent-label').textContent),
        aria:chips().map(node => node.getAttribute('aria-label')),
        states:chips().map(node => ['running','waiting','completed','failed'].find(state => node.classList.contains('is-'+state))),
        origin:view() ? YAAMChat.active().chat.subagentOrigin.id : '',
        heading:view()?.querySelector('.chat-subagent-heading')?.textContent || '',
        status:view()?.querySelector('.chat-subagent-status')?.textContent || '',
        output:view()?.querySelector('[data-chat-field="chat-thread"] .chat-bubble-assistant')?.textContent || '',
        items:YAAMChatSubagents.collect(parent().chat.messages).map(item => ({
          id:item.id,number:item.number,aliases:item.aliases || [],status:item.status,
        })),
      });
      const heading = () => view()?.querySelector('.chat-subagent-heading')?.textContent;
      const initial = snapshot(), historical = [];
      for (let index=0;index<3;index++) { await open(index); historical.push(snapshot()); await back(); }
      const requestIndex = fixture.data.calls.length;
      fixture.enter('Synthetic live naming updates');
      await fixture.until(() => fixture.data.calls.length === requestIndex + 1);
      chips()[1].click();
      fixture.subagent(requestIndex, {id:'live-worker-two',aliases:['legacy-worker-2'],title:'Revisione interfaccia',titleSource:'task',status:'running'});
      await fixture.until(() => heading() === 'Revisione interfaccia');
      const renamed = snapshot();
      // Renaming another worker must also refresh the open session's duplicate suffix.
      fixture.subagent(requestIndex, {id:'legacy-worker-1',title:'Revisione interfaccia',titleSource:'task',status:'running'});
      await fixture.until(() => heading() === 'Revisione interfaccia · 2');
      const duplicates = snapshot();
      // Final events can contain only an alias and a generic title.
      fixture.subagent(requestIndex, {id:'live-worker-two',title:'Subagent',status:'completed',output:'Synthetic final result two'});
      fixture.subagent(requestIndex, {id:'legacy-worker-3',title:'Subagent',status:'failed',output:'Synthetic failure three'});
      fixture.subagent(requestIndex, {id:'legacy-worker-1',title:'Subagent',status:'completed',output:'Synthetic final result one'});
      await fixture.until(() => view()?.querySelector('[data-chat-field="chat-thread"] .chat-bubble-assistant')?.textContent === 'Synthetic final result two');
      const completed = snapshot();
      fixture.finish(requestIndex, 'Synthetic parent complete');
      await fixture.until(() => !parent().isRunning && fixture.data.chats[id].messages.at(-1)?.status === 'complete');
      await window.YAAMChat.flushPendingState();
      const saved = YAAMChatSubagents.collect(fixture.data.chats[id].messages).map(item => ({
        id:item.id,number:item.number,aliases:item.aliases || [],status:item.status,
      }));
      await back();
      fixture.click('#chat-new');
      await fixture.settle();
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      await fixture.until(() => YAAMChat.active()?.id === id && chips().length === 3);
      const reopened = [];
      for (let index=0;index<3;index++) { await open(index); reopened.push(snapshot()); await back(); }
      return {initial,historical,renamed,duplicates,completed,saved,reopened};
    })()`);
    const historicalLabels = ['Synthetic task 1', 'Synthetic task 2', 'Synthetic task 3'];
    const finalLabels = ['Revisione interfaccia · 1', 'Revisione interfaccia · 2', 'Synthetic task 3'];
    assert.deepEqual(result.initial.labels, historicalLabels);
    for (const [index, item] of result.historical.entries()) {
      assert.equal(item.heading, historicalLabels[index]);
      assert.equal(item.output, `Synthetic result ${index + 1}`);
      assert.equal(item.origin, `legacy-worker-${index + 1}`);
    }
    assert.deepEqual(result.renamed.labels, ['Synthetic task 1', 'Revisione interfaccia', 'Synthetic task 3']);
    assert.equal(result.renamed.heading, 'Revisione interfaccia');
    assert.equal(result.renamed.status, 'Running');
    assert.deepEqual(result.duplicates.labels, finalLabels);
    assert.equal(result.duplicates.heading, finalLabels[1]);
    assert.deepEqual(result.completed.labels, finalLabels);
    assert.equal(result.completed.heading, finalLabels[1]);
    // Native completion waits for the parent's verification; it is not "Completed".
    assert.equal(result.completed.status, 'Waiting');
    assert.equal(result.completed.output, 'Synthetic final result two');
    assert.deepEqual(result.completed.states, ['waiting', 'waiting', 'failed']);
    assert.equal(result.completed.origin, 'legacy-worker-2');
    for (const snapshot of [result.initial, ...result.historical, result.renamed, result.duplicates, result.completed, ...result.reopened]) {
      assert.deepEqual(snapshot.items.map(item => item.id), ['legacy-worker-1', 'legacy-worker-2', 'legacy-worker-3']);
      assert.deepEqual(snapshot.items.map(item => item.number), [1, 2, 3]);
      assert.deepEqual(snapshot.aria, snapshot.labels.map(label => 'Open subagent: '+label));
    }
    assert.deepEqual(result.saved, result.completed.items);
    assert.deepEqual(result.saved[1].aliases, ['live-worker-two']);
    for (const [index, item] of result.reopened.entries()) {
      assert.deepEqual(item.labels, finalLabels);
      assert.equal(item.heading, finalLabels[index]);
      assert.equal(item.status, index === 2 ? 'Failed' : 'Waiting');
      assert.deepEqual(item.items, result.saved);
    }
  });

  await test('subagent dismissal is completed-only, persists across aliases and reopening, and rolls back failed saves', async () => {
    const result = await page(`(async () => {
      const id = 'chat-subagent-dismiss-fixture';
      // Only a subagent the parent marked completed can be archived.
      const resolution = summary => ({source:'llm',summary,previousStatus:'waiting',resolvedAt:'2026-09-20T10:00:00.000Z'});
      const subagents = [
        {id:'working',title:'Check interface',titleSource:'task',status:'running',input:'Check the interface',output:'Working'},
        {id:'finished',aliases:['finished-child'],title:'Review parser',titleSource:'task',status:'completed',input:'Review the parser',output:'Parser reviewed',
          resolution:resolution('The parent verified the parser review.')},
        {id:'failed',title:'Run tests',titleSource:'task',status:'failed',input:'Run the tests',output:'Test failure'},
      ];
      fixture.data.chats[id] = {id,title:'Synthetic subagent dismissal',provider:'openai',model:'gpt-5.4',effort:'medium',messages:[
        {role:'user',content:'Synthetic parent task'},
        {role:'assistant',content:'Synthetic parent answer',status:'complete',subagents:JSON.parse(JSON.stringify(subagents))},
      ]};
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      // Chips and their close buttons belong to the parent chat; opening a chip
      // shows the subagent in its own continuation chat, left with its Back button.
      const parent = () => YAAMChat.forConversation(id);
      const list = () => parent()?.root.querySelector('[data-chat-field="chat-subagents"]');
      const buttons = () => [...(list()?.querySelectorAll('.chat-subagent-dismiss') || [])];
      const labels = () => [...(list()?.querySelectorAll('.chat-subagent-label') || [])].map(node => node.textContent);
      const view = () => YAAMChat.active()?.chat?.subagentOrigin ? YAAMChat.active().root : null;
      const open = async (index, heading) => { list().querySelectorAll('.chat-subagent')[index].click(); await fixture.until(() => view()?.querySelector('.chat-subagent-heading')?.textContent === heading); };
      const back = async () => { view().querySelector('.chat-subagent-back').click(); await fixture.until(() => YAAMChat.active()?.id === id); };
      await fixture.until(() => YAAMChat.active()?.id === id && buttons().length === 3);
      const initial = buttons().map(button => ({disabled:button.disabled,text:button.textContent,aria:button.getAttribute('aria-label'),visible:button.checkVisibility()}));
      const savesBefore = fixture.data.saveInputs.length, abortsBefore = fixture.data.aborts.length, confirmsBefore = fixture.data.confirms.length;
      buttons()[0].click(); buttons()[2].click();
      await fixture.settle();
      const blocked = {labels:labels(),saves:fixture.data.saveInputs.length-savesBefore,confirms:fixture.data.confirms.length-confirmsBefore};
      const requestIndex = fixture.data.calls.length;
      fixture.enter('Synthetic late subagent events');
      await fixture.until(() => fixture.data.calls.length === requestIndex+1);
      await open(1, 'Review parser');
      await back();
      // Archiving is irreversible: the user confirms it first.
      const confirmsBeforeArchive = fixture.data.confirms.length;
      buttons()[1].click();
      await fixture.until(() => buttons().length === 2 && fixture.data.chats[id].dismissedSubagents?.includes('finished-child'));
      const dismissed = {labels:labels(),banner:!!parent().root.querySelector('.chat-subagent-banner'),parent:parent().root.querySelector('[data-chat-field="chat-thread"]').textContent,
        confirmations:fixture.data.confirms.length-confirmsBeforeArchive,archived:fixture.data.archivedSubagents.filter(entry => entry.id === id).map(entry => entry.agentId)};
      fixture.subagent(requestIndex,{id:'finished-child',title:'Subagent',status:'completed',output:'Late parser result'});
      fixture.subagent(requestIndex,{id:'working',title:'Check interface',titleSource:'task',status:'completed',output:'Interface checked'});
      await fixture.settle();
      // The native end leaves the child waiting; the parent's verification makes it archivable.
      const lateNative = {labels:labels(),disabled:buttons().map(button => button.disabled)};
      fixture.resolveSubagent(requestIndex,{id:'working',source:'llm',previousStatus:'waiting',resolvedAt:'2026-09-20T10:05:00.000Z',summary:'The parent verified the interface check.'});
      await fixture.until(() => !buttons()[0].disabled);
      const late = {labels:labels(),disabled:buttons().map(button => button.disabled)};
      await open(1, 'Run tests');
      await back();
      fixture.data.failNextSave = 1;
      buttons()[0].click();
      await fixture.until(() => buttons().length === 2 && parent().root.querySelector('.chat-error'));
      const rollback = {labels:labels(),error:parent().root.querySelector('.chat-error').textContent,hidden:parent().chat.dismissedSubagents};
      fixture.finish(requestIndex,'Synthetic parent finished');
      await fixture.until(() => !parent().isRunning && fixture.data.chats[id].messages.at(-1)?.status === 'complete');
      await window.YAAMChat.flushPendingState();
      const saved = JSON.parse(JSON.stringify(fixture.data.chats[id]));
      fixture.click('#chat-new');
      await fixture.settle();
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      await fixture.until(() => YAAMChat.active()?.id === id && buttons().length === 2);
      return {initial,blocked,dismissed,lateNative,late,rollback,saved,reopened:labels(),aborts:fixture.data.aborts.length-abortsBefore};
    })()`);
    assert.deepEqual(result.initial.map(item => item.disabled), [true,false,true]);
    // The X appears only on the subagent the parent marked completed.
    assert.deepEqual(result.initial.map(item => item.visible), [false,true,false]);
    assert.ok(result.initial.every(item => item.text === '×' && item.aria));
    assert.deepEqual(result.blocked, {labels:['Check interface','Review parser','Run tests'],saves:0,confirms:0});
    assert.deepEqual(result.dismissed.labels, ['Check interface','Run tests']);
    assert.equal(result.dismissed.banner, false);
    assert.match(result.dismissed.parent, /Synthetic parent answer/);
    assert.equal(result.dismissed.confirmations, 1);
    assert.deepEqual(result.dismissed.archived, ['finished']);
    assert.deepEqual(result.lateNative, {labels:['Check interface','Run tests'],disabled:[true,true]});
    assert.deepEqual(result.late, {labels:['Check interface','Run tests'],disabled:[false,true]});
    assert.deepEqual(result.rollback.labels, ['Check interface','Run tests']);
    assert.match(result.rollback.error, /Impossibile salvare la chat/);
    assert.deepEqual(result.rollback.hidden, ['finished','finished-child']);
    assert.deepEqual(result.saved.dismissedSubagents, ['finished','finished-child']);
    assert.equal(result.saved.messages[1].subagents.length, 3);
    assert.equal(result.saved.messages[1].subagents[1].output, 'Parser reviewed');
    assert.ok(result.saved.messages[1].subagents[1].aliases.includes('finished-child'));
    assert.equal(result.saved.messages.some(message => message.subagents?.some(item => item.id === 'finished-child')), false,
      'a late event for a dismissed alias must not create another child');
    assert.deepEqual(result.reopened, ['Check interface','Run tests']);
    assert.equal(result.aborts, 0);
  });

  for (const provider of ['openai', 'claude', 'grok']) for (const theme of ['light', 'dark']) {
    await test('manual subagent resolution updates history, survives stale events and enables closing · '+provider+' · '+theme, async () => {
      const result = await page(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const id = 'resolved-subagent-${provider}-${theme}';
        fixture.data.chats[id] = {id,title:'Synthetic stalled work',provider:${JSON.stringify(provider)},model:'fixture-model',effort:'medium',messages:[
          {role:'user',content:'Review the parser'},
          {role:'assistant',status:'complete',content:'Some work is pending',subagents:[
            {id:'stalled-native',title:'Check parser',titleSource:'task',input:'Review the parser',status:'running',output:'Last recorded activity'},
            {id:'failed-native',title:'Check tests',titleSource:'task',input:'Verify tests',status:'failed',failureReason:'CLI disconnected',output:'Original failure evidence'},
          ]},
        ]};
        window.YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        // Close buttons live in the parent chat; an opened subagent is its own continuation chat.
        const parent=()=>YAAMChat.forConversation(id),list=()=>parent()?.root.querySelector('[data-chat-field="chat-subagents"]');
        const buttons=()=>[...(list()?.querySelectorAll('.chat-subagent-dismiss')||[])];
        const progress=()=>document.querySelector('[data-chat-id="'+id+'"] .chat-history-state-item[data-kind^="subagents"]')?.textContent;
        const view=()=>YAAMChat.active()?.chat?.subagentOrigin?YAAMChat.active().root:null;
        const back=async()=>{view().querySelector('.chat-subagent-back').click();await fixture.until(()=>YAAMChat.active()?.id===id);};
        const failureDetail=()=>view()?.querySelector('.chat-subagent-failure:not(.chat-subagent-resolution) .chat-subagent-failure-detail')?.textContent;
        await fixture.until(() => YAAMChat.active()?.id === id && buttons().length===2);
        const before=buttons().map(button=>button.disabled);
        await fixture.until(() => progress() === '0/2');
        const index=fixture.data.calls.length;
        fixture.enter('Verify whether the pending tasks have been resolved');
        await fixture.until(() => fixture.data.calls.length===index+1);
        const request=JSON.parse(JSON.stringify(fixture.data.calls[index]));
        const resolve=(target,previousStatus)=>({id:target,source:'llm',previousStatus,resolvedAt:'2026-09-20T19:45:00.000Z',summary:'The parent verified the fix and its regression tests.'});
        list().querySelector('.chat-subagent').click();
        fixture.resolveSubagent(index,resolve('stalled-native','running'));
        await fixture.until(() => !!view()?.querySelector('.chat-subagent-resolution') && !buttons()[0].disabled);
        await fixture.until(() => progress() === '1/2');
        const visible={title:view().querySelector('.chat-subagent-resolution .chat-subagent-failure-title').textContent,
          detail:view().querySelector('.chat-subagent-resolution .chat-subagent-failure-detail').textContent,
          status:view().querySelector('.chat-subagent-status').textContent};
        fixture.subagent(index,{id:'stalled-native',title:'Check parser',status:'running',output:'Late old stream event'});
        await fixture.settle();
        const staleDisabled=buttons()[0].disabled;
        fixture.subagent(index,{id:'stalled-native',title:'Check parser',status:'failed',failureReason:'Late stream disconnection'});
        await fixture.until(() => /Late stream disconnection/.test(failureDetail() || ''));
        const lateFailure=failureDetail();
        fixture.finish(index,'Verified by the parent');
        await fixture.until(() => fixture.data.chats[id].messages.at(-1)?.status === 'complete');
        fixture.resolveSubagent(index,resolve('failed-native','failed'));
        await fixture.until(() => !buttons()[1].disabled);
        await fixture.until(() => progress() === '2/2');
        await back();
        list().querySelectorAll('.chat-subagent')[1].click();
        await fixture.until(() => YAAMChat.active()?.chat?.subagentOrigin?.id === 'failed-native' && failureDetail());
        const failureEvidence=failureDetail();
        await window.YAAMChat.flushPendingState();
        const saved=JSON.parse(JSON.stringify(fixture.data.chats[id]));
        await back();
        fixture.click('#chat-new');await fixture.settle();
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => YAAMChat.active()?.id === id && buttons().length===2);
        const reloaded=buttons().map(button=>button.disabled);
        const summaries=window.YAAMChatContext.collectSubagentSummaries(saved.messages,{answerText:window.YAAMLlmOutput.answerText});
        const confirmsBefore=fixture.data.confirms.length;
        buttons()[0].click();
        await fixture.until(() => buttons().length===1 && fixture.data.chats[id].dismissedSubagents?.includes('stalled-native'));
        await fixture.until(() => progress() === '2/2');
        return {before,request,visible,staleDisabled,lateFailure,failureEvidence,saved,reloaded,summaries,
          dismissed:fixture.data.chats[id].dismissedSubagents,confirmations:fixture.data.confirms.length-confirmsBefore,
          archived:fixture.data.archivedSubagents.filter(entry=>entry.id===id).map(entry=>entry.agentId)};
      })()`);
      assert.deepEqual(result.before,[true,true]);
      assert.ok(result.request.subagentSummaries.every(item=>item.needsReview===true));
      assert.equal(result.visible.title,'Task marked resolved by the model');
      assert.equal(result.visible.status,'Task resolved');
      assert.match(result.visible.detail,/parent verified/);
      assert.equal(result.staleDisabled,false);
      assert.equal(result.lateFailure,'Late stream disconnection');
      assert.equal(result.failureEvidence,'CLI disconnected');
      assert.deepEqual(result.reloaded,[false,false]);
      assert.equal(result.saved.messages[1].subagents[1].output,'Original failure evidence');
      assert.ok(result.summaries.every(item=>item.status==='completed' && item.resolution && !item.needsReview));
      assert.equal(result.summaries.find(item=>item.id==='failed-native').failureReason,'CLI disconnected');
      // Archiving the verified task asks the user first, then reaches the parent's storage.
      assert.equal(result.confirmations,1);assert.deepEqual(result.archived,['stalled-native']);
      assert.deepEqual(result.dismissed,['stalled-native']);
    });
  }

  async function prepareSubagentClose(theme, mode) {
    win.webContents.sendInputEvent({type:'mouseMove',x:10,y:10});
    return page(`(async () => {
      document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      const id = 'subagent-close-${theme}-${mode}';
      // The close button exists only on subagents the parent marked completed.
      const resolution = summary => ({source:'llm',summary,previousStatus:'waiting',resolvedAt:'2026-09-20T10:00:00.000Z'});
      fixture.data.chats[id] = {id,title:'Synthetic close interaction',provider:'openai',model:'gpt-5.4',effort:'medium',messages:[
        {role:'user',content:'Review the parser and interface'},
        {role:'assistant',status:'complete',content:'Review in progress',subagents:[
          {id:'close-target',aliases:['close-target-native'],title:'Review parser',titleSource:'task',status:'completed',output:'Parser reviewed',
            resolution:resolution('The parent verified the parser review.')},
          {id:'close-second',title:'Review interface',titleSource:'task',status:'completed',output:'Interface reviewed',
            resolution:resolution('The parent verified the interface review.')},
        ]},
      ]};
      window.YAAMChat.show();
      await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
      fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
      await fixture.until(() => document.querySelector('.chat-history-item.is-current')?.dataset.chatId === id);
      const index=fixture.data.calls.length;
      fixture.enter('Continue the synthetic checks');
      await fixture.until(() => fixture.data.calls.length === index+1);
      fixture.subagent(index,{id:'live-close-worker',title:'Run regression checks',titleSource:'task',status:'running',output:'Checking'});
      await fixture.until(() => document.querySelectorAll('#chat-subagents .chat-subagent-dismiss').length === 3);
      const button=document.querySelector('#chat-subagents .chat-subagent-dismiss');
      button.scrollIntoView({block:'nearest'});
      await fixture.settle();
      const rect=button.getBoundingClientRect();
      window.closeInteractionFixture={id,index,button,top:rect.top,left:rect.left};
      return {x:Math.round(rect.left+rect.width/2),y:Math.round(rect.top+rect.height/2),edgeX:Math.ceil(rect.left+2),edgeY:Math.floor(rect.bottom-0.1)};
    })()`);
  }

  for (const theme of ['light','dark']) {
    await test('subagent status is painted above the dot on hover in '+theme, async () => {
      await prepareSubagentClose(theme, 'status');
      const point = await page(`(() => {
        const mark = document.querySelector('#chat-subagents .chat-subagent-mark');
        const rect = mark.getBoundingClientRect();
        fixture.originalStatusI18n = YAAM.getI18nSync;
        fixture.statusTip = mark.closest('.chat-subagent-entry').querySelector('.chat-subagent-tip');
        return {x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2)};
      })()`);
      try {
        const catalog = require('./flat-translations.cjs');
        for (const language of ['en', 'it']) {
          // Also hit the padding immediately to the left of the painted dot.
          win.webContents.sendInputEvent({type:'mouseMove', x:point.x - (language === 'it' ? 8 : 0), y:point.y});
          const expected = catalog[language]['Task resolved'];
          const bounds = await page(`(async () => {
            YAAM.getI18nSync = () => ({language:${JSON.stringify(language)}, translations:{'Task resolved':${JSON.stringify(expected)}}});
            window.dispatchEvent(new Event('YAAM:language-changed'));
            await fixture.until(() => fixture.statusTip?.checkVisibility() && fixture.statusTip.innerText === ${JSON.stringify(expected)});
            const rect = fixture.statusTip.getBoundingClientRect();
            return {x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height)};
          })()`);
          assert.ok(bounds.width > 20 && bounds.height > 10 && bounds.y + bounds.height < point.y);
          assert.ok(Math.abs(bounds.x - point.x) < 12, 'the tooltip belongs to the hovered dot');
          const painted = await win.webContents.capturePage(bounds);
          win.webContents.sendInputEvent({type:'mouseMove', x:10, y:10});
          await page('fixture.until(() => !fixture.statusTip.checkVisibility())');
          const cleared = await win.webContents.capturePage(bounds);
          assert.notDeepEqual(painted.toPNG(), cleared.toPNG(), 'hover must change pixels above the scrollable chip list');
        }
        win.webContents.sendInputEvent({type:'mouseMove', ...point});
        for (const type of ['mouseDown', 'mouseUp']) {
          win.webContents.sendInputEvent({type, button:'left', clickCount:1, ...point});
        }
        await page("fixture.until(() => YAAMChat.active()?.chat.subagentOrigin?.id === 'close-target')");
      } finally {
        await page(`(() => {
          YAAM.getI18nSync = fixture.originalStatusI18n;
          window.dispatchEvent(new Event('YAAM:language-changed'));
          fixture.finish(closeInteractionFixture.index, 'Status verified');
        })()`);
      }
    });

    await test('subagent close hover keeps its hit area stationary in '+theme,async()=>{
      const point=await prepareSubagentClose(theme,'hover');
      win.webContents.sendInputEvent({type:'mouseMove',x:point.edgeX,y:point.edgeY});
      const result=await page(`(async()=>{
        const state=window.closeInteractionFixture,samples=[];
        for(let i=0;i<24;i++) {
          await new Promise(resolve=>requestAnimationFrame(resolve));
          const box=state.button.getBoundingClientRect();
          samples.push({top:box.top,left:box.left,hover:state.button.matches(':hover')});
        }
        fixture.finish(state.index,'Synthetic hover check finished');
        await fixture.until(()=>fixture.data.chats[state.id].messages.at(-1)?.status==='complete');
        return {initialTop:state.top,initialLeft:state.left,samples};
      })()`);
      assert.ok(result.samples.some(sample=>sample.hover),'the real pointer must reach the close button');
      assert.ok(result.samples.every(sample=>Math.abs(sample.top-result.initialTop)<0.05&&Math.abs(sample.left-result.initialLeft)<0.05),
        'hover must not move the button or its mouse hit area');
    });

    await test('subagent close accepts a real mouse click across streaming updates in '+theme,async()=>{
      const point=await prepareSubagentClose(theme,'mouse');
      win.webContents.sendInputEvent({type:'mouseMove',x:point.x,y:point.y});
      await page(`fixture.settle()`);
      win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x:point.x,y:point.y});
      const during=await page(`(async()=>{
        const state=window.closeInteractionFixture;
        for(let i=0;i<5;i++)fixture.subagent(state.index,{id:'live-close-worker',title:'Run regression checks',titleSource:'task',status:'running',output:'Checking '+i});
        fixture.subagent(state.index,{id:'close-target-native',aliases:['close-target'],title:'Review parser',titleSource:'reported',status:'completed',output:'Confirmed parser result'});
        await fixture.settle();
        return {same:document.querySelector('#chat-subagents .chat-subagent-dismiss')===state.button,connected:state.button.isConnected,
          focused:document.activeElement===state.button};
      })()`);
      win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:point.x,y:point.y});
      const after=await page(`(async()=>{
        const state=window.closeInteractionFixture;
        await new Promise(resolve=>setTimeout(resolve,200));
        const hidden=window.YAAMChat.active().chat.dismissedSubagents||[];
        const labels=[...document.querySelectorAll('#chat-subagents .chat-subagent-label')].map(node=>node.textContent);
        fixture.finish(state.index,'Synthetic pointer check finished');
        await fixture.until(()=>fixture.data.chats[state.id].messages.at(-1)?.status==='complete');
        return {hidden,labels,saved:fixture.data.chats[state.id].dismissedSubagents||[]};
      })()`);
      assert.ok(after.hidden.includes('close-target')&&after.hidden.includes('close-target-native'),
        'mouse release must dismiss the target: '+JSON.stringify({during,after}));
      assert.deepEqual(during,{same:true,connected:true,focused:true},'streaming must preserve the pressed element');
      assert.ok(after.saved.includes('close-target'),'a real mouse click must persist dismissal');
      assert.deepEqual(after.labels,['Review interface','Run regression checks']);
    });

    await test('subagent close preserves keyboard focus across streaming updates in '+theme,async()=>{
      await prepareSubagentClose(theme,'keyboard');
      const focused=await page(`(async()=>{
        const state=window.closeInteractionFixture;state.button.focus();
        fixture.subagent(state.index,{id:'live-close-worker',title:'Run regression checks',titleSource:'task',status:'running',output:'Keyboard check'});
        fixture.subagent(state.index,{id:'close-target-native',aliases:['close-target'],title:'Review parser keyboard',titleSource:'reported',status:'completed',output:'Updated result'});
        await fixture.settle();
        return {same:document.querySelector('#chat-subagents .chat-subagent-dismiss')===state.button,
          focused:document.activeElement===state.button,aria:state.button.getAttribute('aria-label')};
      })()`);
      win.webContents.sendInputEvent({type:'keyDown',keyCode:'Return'});
      win.webContents.sendInputEvent({type:'char',keyCode:'\r'});
      win.webContents.sendInputEvent({type:'keyUp',keyCode:'Return'});
      const dismissed=await page(`(async()=>{
        const state=window.closeInteractionFixture;await new Promise(resolve=>setTimeout(resolve,200));
        const hidden=(window.YAAMChat.active().chat.dismissedSubagents||[]).includes('close-target');
        fixture.finish(state.index,'Synthetic keyboard check finished');
        await fixture.until(()=>fixture.data.chats[state.id].messages.at(-1)?.status==='complete');
        return hidden;
      })()`);
      assert.equal(focused.same,true);assert.equal(focused.focused,true);
      assert.match(focused.aria,/Review parser keyboard/,'the reused button must expose the current task title');
      assert.equal(dismissed,true,'Enter must close the focused subagent after streaming updates');
    });
  }

  await test('subagent close cannot dismiss a task that resumes while the mouse is pressed',async()=>{
    const point=await prepareSubagentClose('light','resume');
    win.webContents.sendInputEvent({type:'mouseMove',x:point.x,y:point.y});
    await page(`fixture.settle()`);
    win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x:point.x,y:point.y});
    const during=await page(`(async()=>{
      const state=window.closeInteractionFixture,enabledBefore=!state.button.disabled;
      // A new task clears the parent's earlier resolution (resolution: null in the engine's event).
      fixture.subagent(state.index,{id:'close-target-native',aliases:['close-target'],title:'Review parser resumed',titleSource:'reported',status:'running',output:'Checking a new case',resolution:null});
      await fixture.settle();
      return {enabledBefore,same:document.querySelector('#chat-subagents .chat-subagent-dismiss')===state.button,disabled:state.button.disabled};
    })()`);
    win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:point.x,y:point.y});
    const after=await page(`(async()=>{
      const state=window.closeInteractionFixture;await new Promise(resolve=>setTimeout(resolve,100));
      const hidden=window.YAAMChat.active().chat.dismissedSubagents||[];
      fixture.finish(state.index,'Synthetic resumed check finished');
      await fixture.until(()=>fixture.data.chats[state.id].messages.at(-1)?.status==='complete');
      return hidden;
    })()`);
    assert.deepEqual(during,{enabledBefore:true,same:true,disabled:true});
    assert.equal(after.includes('close-target'),false);
    assert.equal(after.includes('close-target-native'),false);
  });

  await test('context ring uses 50 and 80 percent thresholds across model capacities', async () => {
    const cases = [[0,200000,'ok'],[87000,258400,'ok'],[99999,200000,'ok'],[100000,200000,'warn'],
      [159999,200000,'warn'],[160000,200000,'alert'],[300000,200000,'alert'],
      [32000,40000,'alert'],[100000,1000000,'ok']];
    const result = await page(`(async()=>{
      fixture.click('#chat-new');await fixture.settle();const index=fixture.data.calls.length;
      fixture.enter('Measure context');await fixture.until(()=>fixture.data.calls.length===index+1);
      const readings=[];
      for(const theme of ['light','dark']) {
        document.documentElement.dataset.theme=theme;
        for(const [used,total] of ${JSON.stringify(cases)}) {
          fixture.context(index,{used,total,usedKnown:true,totalEstimated:false});await fixture.settle();
          const button=document.getElementById('chat-context-usage');
          readings.push({used,total,theme,tone:button.dataset.contextTone,fill:button.style.getPropertyValue('--context-fill'),
            color:getComputedStyle(button.querySelector('.chat-context-ring')).getPropertyValue('--context-color').trim()});
        }
      }
      fixture.finish(index,'Measured');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
      return readings;
    })()`);
    for (const [i, reading] of result.entries()) {
      const [used,total,tone]=cases[i%cases.length];
      assert.equal(reading.tone,tone);assert.equal(reading.fill,`${Math.min(1,used/total)*100}%`);
      assert.ok(reading.color);
    }
    for(const theme of ['light','dark']) assert.equal(new Set(result.filter(item=>item.theme===theme).map(item=>item.color)).size,3);
  });

  await test('folder attachments from paperclip and textarea drop persist without previews and reach the model as paths', async () => {
    const originalFolder=path.join(scratch,'original-folder'),aliasFolder=path.join(scratch,'Research.pdf');
    fs.mkdirSync(originalFolder);fs.symlinkSync(originalFolder,aliasFolder);
    const [selectedAlias]=await require('../src/main/chat-import-files').importDroppedChatFiles([aliasFolder]);
    const result=await page(`(async()=>{
      fixture.click('#chat-new');await fixture.settle();
      const original={choose:YAAM.chooseChatFiles,import:YAAM.importChatFiles,path:YAAM.droppedChatFilePath,
        image:YAAM.previewChatImage,document:YAAM.previewChatDocument};
      const folders=[${JSON.stringify(selectedAlias)},
        {name:'Dati con spazi',path:'/offline/Dati con spazi',kind:'folder'}];
      let requests=0;const imported=[];
      YAAM.previewChatImage=async()=>{requests++;return {ok:false}};
      YAAM.previewChatDocument=async()=>{requests++;return {ok:false}};
      try {
        YAAM.chooseChatFiles=async()=>[folders[0]];fixture.click('#chat-attach');await fixture.settle();
        YAAM.droppedChatFilePath=file=>folders[1].path;
        YAAM.importChatFiles=async paths=>{imported.push(...paths);return [folders[1],folders[0]]};
        const transfer=new DataTransfer();transfer.items.add(new File([''],'Dati con spazi'));
        const input=document.getElementById('chat-input');
        for(const type of ['dragenter','dragover','drop'])input.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:transfer}));
        await fixture.settle();await YAAMChat.flushPendingState();
        const id=YAAMChat.active().id,draft=JSON.parse(JSON.stringify(fixture.data.chats[id].composerState.draft));
        const visiblePreviews=[...document.querySelectorAll('#chat-attachments .markdown-artifact-preview')].filter(node=>node.checkVisibility()).length;
        const names=[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent);
        fixture.click('#chat-new');await fixture.settle();
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.settle();
        const restored=[...document.querySelectorAll('#chat-attachments .chat-chip-name')].map(node=>node.textContent);
        const index=fixture.data.calls.length;fixture.click('#chat-send');await fixture.until(()=>fixture.data.calls.length===index+1);
        const request=JSON.parse(fixture.data.calls[index].prompt.split('Current user message (JSON):')[1]);
        const liveAttachments=fixture.data.calls[index].attachments;
        fixture.finish(index,'Cartelle ricevute');await fixture.until(()=>!document.getElementById('chat-send').classList.contains('is-stop'));
        await YAAMChat.flushPendingState();
        const saved=fixture.data.chats[id].messages.find(message=>message.role==='user').attachments;
        fixture.click('#chat-new');await fixture.settle();
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');await fixture.settle();
        const reopened=YAAMChat.active().chat.messages.find(message=>message.role==='user').attachments;
        await YAAMChatAttachmentPreview.refresh(document.getElementById('chat-thread'));
        return {folders,draft,visiblePreviews,names,restored,imported,request,saved,reopened,requests,liveAttachments};
      } finally {
        YAAM.chooseChatFiles=original.choose;YAAM.importChatFiles=original.import;YAAM.droppedChatFilePath=original.path;
        YAAM.previewChatImage=original.image;YAAM.previewChatDocument=original.document;
      }
    })()`);
    assert.equal(result.visiblePreviews,0);assert.equal(result.requests,0);
    assert.deepEqual(result.names,result.folders.map(item=>item.name));assert.deepEqual(result.restored,result.names);
    assert.deepEqual(result.imported,[result.folders[1].path]);assert.deepEqual(result.draft.attachments,result.folders);
    assert.deepEqual(result.request.attachments,result.folders.map(({realPath,...reference})=>reference));assert.deepEqual(result.saved,result.folders);
    assert.deepEqual(result.liveAttachments,result.folders);
    assert.deepEqual(result.reopened,result.folders);
    assert.equal(result.request.content,'');
  });

  await test('notification dismissal follows direct opening, section return and notification clicks without clearing the previous chat', async () => {
    const result = await page(`(async () => {
      for (const id of ['notify-a','notify-b']) fixture.data.chats[id] = {id,title:id,provider:'openai',model:'gpt-a',effort:'low',messages:[]};
      await YAAMChat.openChat('notify-b');
      fixture.data.clearedNotifications = [];
      await YAAMChat.openChat('notify-a');
      const direct = [...fixture.data.clearedNotifications];
      fixture.data.clearedNotifications = [];
      YAAMChat.hide(); YAAMChat.show();
      const returned = [...fixture.data.clearedNotifications];
      await YAAMChat.openChat('notify-b');
      fixture.data.clearedNotifications = [];
      await fixture.data.openNotification({conversationId:'notify-a'});
      return {direct,returned,clicked:fixture.data.clearedNotifications,active:YAAMChat.active().id};
    })()`);
    assert.ok(result.direct.includes('notify-a'));
    assert.ok(!result.direct.includes('notify-b'));
    assert.ok(result.returned.includes('notify-a'));
    assert.deepEqual(result.clicked, ['notify-a']);
    assert.equal(result.active, 'notify-a');
  });

  await test('a finished response asks the main process for a system notification; a stopped one does not, a failed one carries its error', async () => {
    const result = await page(`(async () => {
      const idle = () => !document.getElementById('chat-send').classList.contains('is-stop');
      fixture.click('#chat-new'); await fixture.settle();
      const before = fixture.data.notifications.length, calls = fixture.data.calls.length;
      fixture.enter('Notifica di prova');
      await fixture.until(() => fixture.data.calls.length === calls + 1);
      const conversationId = fixture.data.calls.at(-1).conversationId;
      fixture.finish(fixture.data.requests.length - 1, 'Ecco la **risposta** finale.\\n\\nSeconda riga.');
      await fixture.until(() => fixture.data.notifications.length === before + 1 && idle());
      const done = fixture.data.notifications.at(-1);
      // Stopped by the user: no notification.
      fixture.click('#chat-new'); await fixture.settle();
      fixture.enter('Fermami');
      await fixture.until(() => fixture.data.calls.length === calls + 2 && !idle());
      const aborts = fixture.data.aborts.length;
      fixture.click('#chat-send');
      await fixture.until(() => fixture.data.aborts.length === aborts + 1 && idle());
      const afterStop = fixture.data.notifications.length;
      // Failed: the notification carries the localized error.
      fixture.click('#chat-new'); await fixture.settle();
      fixture.enter('Fallisci');
      await fixture.until(() => fixture.data.calls.length === calls + 3);
      const request = fixture.data.requests.at(-1); request.finished = true;
      request.resolve({ ok: false, errorKey: 'Execution failed.', detail: 'boom', stdout: '' });
      await fixture.until(() => fixture.data.notifications.length === before + 2 && idle());
      return { done, conversationId, afterStop: afterStop - before, failed: fixture.data.notifications.at(-1), expectedError: t('Execution failed.') };
    })()`);
    assert.equal(result.done.conversationId, result.conversationId);
    assert.ok(result.done.title.length > 0, 'the chat title is the notification title');
    assert.equal(result.done.body, 'Ecco la **risposta** finale.\n\nSeconda riga.', 'the answer text is passed as is; the main process flattens it');
    assert.equal(result.afterStop, 1, 'a stopped turn does not notify');
    assert.equal(result.failed.body, 'boom');
    assert.equal(result.failed.isError, true);
  });

  await test('the notification of a finished response carries the last message of the answer, after its tool and reasoning blocks', async () => {
    const result = await page(`(async () => {
      const idle = () => !document.getElementById('chat-send').classList.contains('is-stop');
      fixture.click('#chat-new'); await fixture.settle();
      const before = fixture.data.notifications.length, calls = fixture.data.calls.length;
      fixture.enter('Aggiorna il file');
      await fixture.until(() => fixture.data.calls.length === calls + 1);
      const fence = String.fromCharCode(96).repeat(3);
      const transcript = ['Controllo i file della cartella.', '', '<<<YAAM_TOOL:Bash>>>', fence, '{"command": "ls"}', fence, '<<<END_YAAM_TOOL>>>', '',
        'Ora modifico il file.', '', '<<<YAAM_THINK>>>', 'Ragiono sul risultato', '<<<END_YAAM_THINK>>>', '', '**Tutto fatto**: il file è stato aggiornato.', ''].join('\\n');
      fixture.finish(fixture.data.requests.length - 1, transcript, { output: 'Controllo i file della cartella.\\n\\nOra modifico il file.\\n\\n**Tutto fatto**: il file è stato aggiornato.' });
      await fixture.until(() => fixture.data.notifications.length === before + 1 && idle());
      return fixture.data.notifications.at(-1);
    })()`);
    assert.equal(result.body, '**Tutto fatto**: il file è stato aggiornato.', 'the last message, not the first; the main process removes the Markdown');
  });

  await test('a request that waits for the person (approval, file access, question) asks for a system notification once, with a summary', async () => {
    const result = await page(`(async () => {
      fixture.click('#chat-new'); await fixture.settle();
      const calls = fixture.data.calls.length, before = fixture.data.interactionNotifications.length;
      fixture.enter('Esegui i test');
      await fixture.until(() => fixture.data.calls.length === calls + 1);
      const index = fixture.data.requests.length - 1;
      const conversationId = fixture.data.calls.at(-1).conversationId;
      const approval = { id: 'notify-approval-1', kind: 'permission', title: 'Bash', tool: 'Bash', detail: 'Run the unit tests\\n\\n{\\n  "command": "npm test"\\n}' };
      fixture.interaction(index, approval);
      fixture.interaction(index, approval); // providers can repeat a pending request
      fixture.interaction(index, { id: 'notify-question-1', kind: 'question', title: 'Question from the model', questions: [{ id: 'q', header: 'Stile', question: 'Quale stile preferisci?', options: [{ label: 'A' }] }] });
      fixture.interaction(index, { id: 'notify-approval-1', kind: 'permission', status: 'resolved' });
      await fixture.settle();
      const notifications = fixture.data.interactionNotifications.slice(before);
      fixture.finish(index, 'Fatto.');
      await fixture.settle();
      return { notifications, conversationId, approval: t('Approval required'), question: t('Your input is needed') };
    })()`);
    assert.equal(result.notifications.length, 2, 'one notification per request; a repeated or resolved request adds none');
    const [approval, question] = result.notifications;
    assert.equal(approval.conversationId, result.conversationId);
    assert.equal(question.conversationId, result.conversationId);
    assert.ok(approval.title.length > 0, 'the chat title is the notification title');
    assert.equal(approval.body, `${result.approval}: Bash — Run the unit tests · npm test`);
    assert.equal(question.body, `${result.question}: Quale stile preferisci?`);
  });

  await test('message times remain visible and reasoning and tool blocks show their start time on hover', async () => {
    const started = Date.now();
    const first = await page(`(async () => {
      fixture.click('#chat-new'); await fixture.settle();
      const calls = fixture.data.calls.length;
      fixture.enter('Che ore sono?');
      await fixture.until(() => fixture.data.calls.length === calls + 1);
      const index = fixture.data.requests.length - 1;
      fixture.emit(index, '<<<YAAM_THINK>>>\\nPenso...\\n<<<END_YAAM_THINK>>>\\n\\n<<<YAAM_T');
      await fixture.settle();
      fixture.emit(index, 'OOL:Read>>>\\n\\x60file.txt\\x60\\n<<<END_YAAM_TOOL>>>\\n\\nSono le due.');
      await fixture.settle();
      fixture.finish(index); // the streamed transcript is the final one, as with a real turn
      await fixture.until(() => fixture.data.requests[index].finished && !document.getElementById('chat-send').classList.contains('is-stop'));
      await fixture.settle();
      const saved = fixture.data.saveInputs.at(-1).messages.slice(-2);
      const user = [...document.querySelectorAll('.chat-msg--user')].at(-1), assistant = [...document.querySelectorAll('.chat-msg--assistant')].at(-1);
      const labelText = assistant.querySelector('.chat-message-label').textContent;
      const userTime = user.querySelector(':scope > time.chat-message-time'), assistantTime = assistant.querySelector('.chat-message-head > time.chat-message-time');
      const blockFolds = [...assistant.querySelectorAll('details.execution-fold[data-chat-disclosure-key]')].filter(fold => fold.dataset.chatDisclosureKey.includes(':'));
      const folds = blockFolds.map(fold => ({ key: fold.dataset.chatDisclosureKey, time: fold.querySelector(':scope > summary > time.chat-block-time')?.dateTime || null, opacity: getComputedStyle(fold.querySelector(':scope > summary > time.chat-block-time')).opacity }));
      for (const fold of assistant.querySelectorAll('details.execution-fold')) fold.open = true;
      const summary = blockFolds[0].querySelector(':scope > summary').getBoundingClientRect();
      const bubble = user.querySelector('.chat-bubble-user').getBoundingClientRect();
      return { saved: saved.map(m => ({ role: m.role, sentAt: m.sentAt, blocks: m.blocks })), sentLabel: t('Sent {when}', { when: 'X' }), completionLabel: t('Completed {when}', { when: 'X' }), providerLabel: window.YAAMProviders.labels[saved[1].provider], labelText, userTime: { text: userTime?.textContent, dateTime: userTime?.dateTime, title: userTime?.title, opacity: getComputedStyle(userTime).opacity },
        assistantTime: { text: assistantTime?.textContent, dateTime: assistantTime?.dateTime, title: assistantTime?.title, opacity: getComputedStyle(assistantTime).opacity }, folds,
        bubble: { x: Math.round(bubble.left + bubble.width / 2), y: Math.round(bubble.top + bubble.height / 2) }, summary: { x: Math.round(summary.left + 20), y: Math.round(summary.top + summary.height / 2) } };
    })()`);
    const iso = value => Number.isFinite(Date.parse(value)) && Date.parse(value) >= started - 1000 && Date.parse(value) <= Date.now() + 1000;
    assert.deepEqual(first.saved.map(m => m.role), ['user', 'assistant']);
    assert.ok(iso(first.saved[0].sentAt), `the user message records its sending time: ${first.saved[0].sentAt}`);
    assert.ok(iso(first.saved[1].sentAt), `the response records its completion time: ${first.saved[1].sentAt}`);
    assert.ok(Date.parse(first.saved[1].sentAt) >= Date.parse(first.saved[0].sentAt));
    assert.deepEqual(first.saved[1].blocks.map(b => [b.kind, b.index, iso(b.at)]), [['thinking', 0, true], ['tool', 0, true]]);
    assert.equal(first.userTime.dateTime, new Date(first.saved[0].sentAt).toISOString());
    assert.equal(first.userTime.text, new Date(first.saved[0].sentAt).toLocaleString('it', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
    assert.equal(first.userTime.title, first.sentLabel.replace('X', first.userTime.text), 'the tooltip is the localized sending label');
    assert.equal(first.assistantTime.dateTime, new Date(first.saved[1].sentAt).toISOString());
    assert.equal(first.assistantTime.title, first.completionLabel.replace('X', first.assistantTime.text));
    assert.equal(first.labelText, first.providerLabel, 'the provider label keeps only the provider name');
    assert.deepEqual(first.folds.map(f => [f.key, f.time === new Date(first.saved[1].blocks.find(b => `${b.kind}:${b.index}` === f.key)?.at).toISOString()]), [['thinking:0', true], ['tool:0', true]]);
    assert.deepEqual([first.userTime.opacity, first.assistantTime.opacity, ...first.folds.map(f => f.opacity)], ['1', '1', '0', '0'], 'message times are visible while block times are revealed on hover');
    win.webContents.sendInputEvent({ type: 'mouseMove', x: first.bubble.x, y: first.bubble.y });
    await page(`fixture.until(() => getComputedStyle([...document.querySelectorAll('.chat-msg--user > time.chat-message-time')].at(-1)).opacity === '1')`);
    fs.writeFileSync(path.join(screenshotRoot, 'YAAM-timestamps-hover-user.png'), (await win.webContents.capturePage()).toPNG());
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
    await page(`fixture.until(() => getComputedStyle([...document.querySelectorAll('.chat-msg--user > time.chat-message-time')].at(-1)).opacity === '1')`);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: first.summary.x, y: first.summary.y });
    await page(`fixture.until(() => getComputedStyle(document.querySelector('details.execution-thinking > summary > time.chat-block-time')).opacity === '1')`);
    fs.writeFileSync(path.join(screenshotRoot, 'YAAM-timestamps-hover-block.png'), (await win.webContents.capturePage()).toPNG());
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
    await page(`fixture.until(() => getComputedStyle(document.querySelector('details.execution-thinking > summary > time.chat-block-time')).opacity === '0')`);
    const stopped = await page(`(async () => {
      fixture.click('#chat-new'); await fixture.settle();
      const calls = fixture.data.calls.length;
      fixture.enter('Fermami'); await fixture.until(() => fixture.data.calls.length === calls + 1 && document.getElementById('chat-send').classList.contains('is-stop'));
      fixture.click('#chat-send'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop')); await fixture.settle();
      const messages = fixture.data.saveInputs.at(-1).messages.slice(-2);
      return messages.map(m => [m.role, typeof m.sentAt, 'blocks' in m]);
    })()`);
    assert.deepEqual(stopped, [['user', 'string', false], ['assistant', 'string', false]], 'a stopped response is stamped too, without blocks');
  });

  await test('the queue pause button holds queued messages and the provider session until play', async () => {
    const running = await page(`(async () => {
      fixture.click('#chat-new'); await fixture.settle();
      const start = fixture.data.calls.length, holds = fixture.data.holds.length;
      fixture.enter('PAUSE_FIRST'); await fixture.until(() => fixture.data.calls.length === start + 1);
      fixture.enter('PAUSE_SECOND'); fixture.enter('PAUSE_THIRD'); await fixture.settle();
      const button = document.getElementById('chat-queue-pause');
      window.__queueSnapshot = () => ({ label: document.getElementById('chat-queue-label').textContent, icon: button.querySelector('.chat-queue-icon').className,
        pressed: button.getAttribute('aria-pressed'), state: button.dataset.state, title: button.title, aria: button.getAttribute('aria-label'),
        hidden: document.getElementById('chat-queue').classList.contains('hidden'), send: document.getElementById('chat-send').title,
        queued: fixture.queued(), calls: fixture.data.calls.length - start, holds: fixture.data.holds.slice(holds) });
      return { id: window.YAAMChat.active().id, start, snapshot: window.__queueSnapshot(),
        expected: { queued: t('Queued messages'), paused: t('Queue paused'), pause: t('Pause queue'), resume: t('Resume queue'), add: t('Add to queue'), send: t('Send') } };
    })()`);
    const { expected, id, start } = running;
    assert.deepEqual(running.snapshot, { label: `${expected.queued} · 2`, icon: 'chat-queue-icon chat-queue-icon--pause', pressed: 'false', state: 'running', title: expected.pause, aria: expected.pause,
      hidden: false, send: 'Stop', queued: ['PAUSE_SECOND', 'PAUSE_THIRD'], calls: 1, holds: [{ conversationId: id, held: true }] });
    fs.writeFileSync(path.join(screenshotRoot, 'YAAM-queue-running.png'), (await win.webContents.capturePage()).toPNG());
    const paused = await page(`(async () => {
      const button = document.getElementById('chat-queue-pause'), start = ${start};
      button.click(); await fixture.settle();
      const afterPause = window.__queueSnapshot();
      fixture.finish(start, 'First answer'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      await new Promise(resolve => setTimeout(resolve, 300));
      await window.YAAMChat.flushPendingState();
      return { afterPause, afterFinish: { ...window.__queueSnapshot(), stored: fixture.data.chats[${JSON.stringify(id)}]?.composerState?.queue?.paused } };
    })()`);
    assert.deepEqual(paused.afterPause, { ...running.snapshot, label: `${expected.paused} · 2`, icon: 'chat-queue-icon chat-queue-icon--play', pressed: 'true', state: 'paused', title: expected.resume, aria: expected.resume,
      holds: [{ conversationId: id, held: true }] });
    assert.deepEqual(paused.afterFinish, { ...paused.afterPause, send: expected.add, stored: true }, 'the finished response does not drain a paused queue; the pause is saved');
    fs.writeFileSync(path.join(screenshotRoot, 'YAAM-queue-pause.png'), (await win.webContents.capturePage()).toPNG());
    const resumed = await page(`(async () => {
      const button = document.getElementById('chat-queue-pause'), start = ${start};
      const snapshot = () => { const { label, pressed, hidden, send, queued, calls, holds } = window.__queueSnapshot(); return { label, pressed, hidden, send, queued, calls, holds: holds.map(item => item.held) }; };
      fixture.enter('PAUSE_FOURTH'); await new Promise(resolve => setTimeout(resolve, 300));
      const afterSend = snapshot();
      fixture.queueAction('PAUSE_THIRD', 'send'); await fixture.until(() => fixture.data.calls.length === start + 2);
      const forced = { ...snapshot(), input: fixture.data.calls[start + 1].input, prompt: fixture.data.calls[start + 1].prompt };
      fixture.finish(start + 1, 'Third answer'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      await new Promise(resolve => setTimeout(resolve, 300));
      const afterForce = snapshot();
      fixture.queueAction('PAUSE_FOURTH', 'delete'); fixture.queueAction('PAUSE_SECOND', 'delete'); await fixture.settle();
      const emptied = snapshot();
      fixture.enter('PAUSE_FIFTH'); await new Promise(resolve => setTimeout(resolve, 300));
      const refilled = snapshot();
      await fixture.until(() => fixture.data.calls.length === start + 3);
      const released = { ...snapshot(), title: button.title };
      fixture.finish(start + 2, 'Fifth answer'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      await fixture.settle();
      const done = snapshot();
      delete window.__queueSnapshot;
      return { afterSend, forced, afterForce, emptied, refilled, released, done, inputs: fixture.data.calls.slice(start).map(call => call.input) };
    })()`);
    assert.deepEqual(resumed.afterSend, { label: `${expected.paused} · 3`, pressed: 'true', hidden: false, send: expected.add, queued: ['PAUSE_SECOND', 'PAUSE_THIRD', 'PAUSE_FOURTH'], calls: 1, holds: [true] }, 'a new message joins the paused queue');
    assert.equal(resumed.forced.input, 'PAUSE_THIRD'); assert.match(resumed.forced.prompt, /First answer/);
    assert.deepEqual(resumed.forced.queued, ['PAUSE_SECOND', 'PAUSE_FOURTH']); assert.equal(resumed.forced.pressed, 'true'); assert.equal(resumed.forced.send, 'Stop');
    assert.deepEqual(resumed.afterForce, { label: `${expected.paused} · 2`, pressed: 'true', hidden: false, send: expected.add, queued: ['PAUSE_SECOND', 'PAUSE_FOURTH'], calls: 2, holds: [true] }, 'Send now delivered one entry and the rest kept waiting');
    assert.deepEqual(resumed.emptied, { label: `${expected.queued} · 0`, pressed: 'false', hidden: true, send: expected.send, queued: [], calls: 2, holds: [true, false] }, 'emptying the queue discards its pause and releases the idle session');
    assert.deepEqual(resumed.refilled, { ...resumed.emptied, send: 'Stop', calls: 3, holds: [true, false, true] }, 'the next message starts without pressing play');
    assert.deepEqual(resumed.released, { label: `${expected.queued} · 0`, pressed: 'false', hidden: true, send: 'Stop', queued: [], calls: 3, holds: [true, false, true], title: expected.pause }, 'the recreated queue is active and the response retains its session');
    assert.deepEqual(resumed.done, { label: `${expected.queued} · 0`, pressed: 'false', hidden: true, send: expected.send, queued: [], calls: 3, holds: [true, false, true, false] });
    assert.deepEqual(resumed.inputs, ['PAUSE_FIRST', 'PAUSE_THIRD', 'PAUSE_FIFTH']);
  });

  await test('Stop interrupts only the current message and pauses the waiting ones like the pause button', async () => {
    const result = await page(`(async () => {
      fixture.click('#chat-new'); await fixture.settle();
      const start = fixture.data.calls.length, aborts = fixture.data.aborts.length, holds = fixture.data.holds.length;
      fixture.enter('STOP_FIRST'); await fixture.until(() => fixture.data.calls.length === start + 1);
      fixture.enter('STOP_SECOND'); fixture.enter('STOP_THIRD'); await fixture.settle();
      const id = window.YAAMChat.active().id, button = document.getElementById('chat-queue-pause'), send = document.getElementById('chat-send');
      const snapshot = () => ({ label: document.getElementById('chat-queue-label').textContent, pressed: button.getAttribute('aria-pressed'), icon: button.querySelector('.chat-queue-icon').className,
        hidden: document.getElementById('chat-queue').classList.contains('hidden'), queued: fixture.queued(), calls: fixture.data.calls.length - start,
        aborts: fixture.data.aborts.length - aborts, send: send.title, running: send.classList.contains('is-stop') });
      fixture.click('#chat-send'); await fixture.until(() => !send.classList.contains('is-stop'));
      await new Promise(resolve => setTimeout(resolve, 400));
      await window.YAAMChat.flushPendingState();
      const stopped = { ...snapshot(), messages: fixture.data.chats[id].messages.map(message => [message.role, message.status || '']),
        stored: { ...fixture.data.chats[id].composerState.queue, pending: fixture.data.chats[id].composerState.queue.pending.map(item => item.text) },
        holds: fixture.data.holds.slice(holds) };
      fixture.enter('STOP_FOURTH'); await new Promise(resolve => setTimeout(resolve, 300));
      const afterSend = snapshot();
      fixture.queueAction('STOP_THIRD', 'send'); await fixture.until(() => fixture.data.calls.length === start + 2);
      fixture.finish(start + 1, 'Third answer'); await fixture.until(() => !send.classList.contains('is-stop'));
      await new Promise(resolve => setTimeout(resolve, 300));
      const afterForce = snapshot();
      button.click(); await fixture.until(() => fixture.data.calls.length === start + 3);
      fixture.finish(start + 2, 'Second answer'); await fixture.until(() => fixture.data.calls.length === start + 4);
      fixture.finish(start + 3, 'Fourth answer'); await fixture.until(() => !send.classList.contains('is-stop'));
      await fixture.settle();
      const drained = snapshot();
      // A Stop with nothing waiting leaves the queue ready for the next message.
      fixture.enter('STOP_ALONE'); await fixture.until(() => fixture.data.calls.length === start + 5);
      fixture.click('#chat-send'); await fixture.until(() => !send.classList.contains('is-stop'));
      await new Promise(resolve => setTimeout(resolve, 300));
      const alone = { ...snapshot(), holds: fixture.data.holds.slice(holds).map(item => item.held) };
      fixture.enter('STOP_AFTER_ALONE'); await fixture.until(() => fixture.data.calls.length === start + 6);
      fixture.finish(start + 5, 'Answer after the lone stop'); await fixture.until(() => !send.classList.contains('is-stop'));
      await fixture.settle();
      return { id, stopped, afterSend, afterForce, drained, alone, done: snapshot(), inputs: fixture.data.calls.slice(start).map(call => call.input),
        expected: { paused: t('Queue paused'), queued: t('Queued messages'), add: t('Add to queue'), send: t('Send'), resume: t('Resume queue') } };
    })()`);
    const { expected } = result;
    assert.deepEqual(result.stopped, { label: `${expected.paused} · 2`, pressed: 'true', icon: 'chat-queue-icon chat-queue-icon--play', hidden: false, queued: ['STOP_SECOND', 'STOP_THIRD'],
      calls: 1, aborts: 1, send: expected.add, running: false, messages: [['user', ''], ['assistant', 'cancelled']],
      stored: { paused: true, held: true, pending: ['STOP_SECOND', 'STOP_THIRD'] }, holds: [{ conversationId: result.id, held: true }] }, 'only the current message was aborted; the rest is paused and saved so');
    const { messages, stored, holds, ...pausedView } = result.stopped;
    assert.deepEqual(result.afterSend, { ...pausedView, label: `${expected.paused} · 3`, queued: ['STOP_SECOND', 'STOP_THIRD', 'STOP_FOURTH'] }, 'a new message only joins the paused queue');
    assert.deepEqual(result.afterForce, { ...result.afterSend, label: `${expected.paused} · 2`, queued: ['STOP_SECOND', 'STOP_FOURTH'], calls: 2 }, 'Send now delivered one entry and the rest kept waiting');
    assert.deepEqual(result.drained, { label: `${expected.queued} · 0`, pressed: 'false', icon: 'chat-queue-icon chat-queue-icon--pause', hidden: true, queued: [], calls: 4, aborts: 1, send: expected.send, running: false });
    assert.deepEqual(result.alone, { ...result.drained, calls: 5, aborts: 2, holds: [true, false, true, false] }, 'a lone Stop pauses nothing that is not there');
    assert.deepEqual(result.done, { ...result.drained, calls: 6, aborts: 2 }, 'the next message after a lone Stop is sent normally');
    assert.deepEqual(result.inputs, ['STOP_FIRST', 'STOP_THIRD', 'STOP_SECOND', 'STOP_FOURTH', 'STOP_ALONE', 'STOP_AFTER_ALONE']);
  });

  await test('queued messages can be dragged above or below each other to change the order of sending, also with the arrow keys', async () => {
    const dragged = await page(`(async () => {
      fixture.click('#chat-new'); await fixture.settle();
      const start = fixture.data.calls.length;
      fixture.enter('ORDER_FIRST'); await fixture.until(() => fixture.data.calls.length === start + 1);
      fixture.enter('ORDER_A'); fixture.enter('ORDER_B'); fixture.enter('ORDER_C'); await fixture.settle();
      const id = window.YAAMChat.active().id;
      const rows = () => [...document.querySelectorAll('.chat-queue-item')];
      const initial = { queued: fixture.queued(), handles: rows().map(row => { const h = row.querySelector('.chat-queue-handle'); return { draggable: h.draggable, disabled: h.disabled, title: h.title, aria: h.getAttribute('aria-label'), icon: h.querySelector('.chat-queue-icon').className }; }),
        layout: [...rows()[0].children].map(c => c.classList.contains('chat-queue-handle') ? 'handle' : c.className) };
      // Drag C above A: dragstart on the handle of C, dragover the upper half of A.
      const transfer = new DataTransfer();
      const source = rows()[2], target = rows()[0], rect = target.getBoundingClientRect();
      const handle = source.querySelector('.chat-queue-handle');
      const started = handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      const dragAllowed = { started, handle: getComputedStyle(handle).webkitUserDrag, icon: getComputedStyle(handle.querySelector('.chat-queue-icon')).webkitUserDrag };
      const dragging = source.classList.contains('is-dragging');
      // Mail updates from a different chat refresh every pane during a drag.
      YAAMChat.active().receiveCorrespondence([]);
      const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: rect.left + 40, clientY: rect.top + 2 });
      target.dispatchEvent(over);
      const marks = { before: target.classList.contains('is-drop-before'), after: target.classList.contains('is-drop-after'), accepted: over.defaultPrevented, others: document.querySelectorAll('.is-drop-before, .is-drop-after').length };
      window.__drag = { transfer, source, target, rect, start, id };
      await fixture.settle();
      return { initial, dragging, dragAllowed, marks, expected: { handle: t('Drag to reorder') } };
    })()`);
    assert.deepEqual(dragged.initial.queued, ['ORDER_A', 'ORDER_B', 'ORDER_C']);
    assert.deepEqual(dragged.initial.handles, Array(3).fill({ draggable: true, disabled: false, title: dragged.expected.handle, aria: dragged.expected.handle, icon: 'chat-queue-icon chat-queue-icon--handle' }));
    assert.deepEqual(dragged.initial.layout, ['handle', 'chat-queue-text', 'chat-queue-actions']);
    assert.equal(dragged.dragging, true);
    assert.deepEqual(dragged.dragAllowed, { started: true, handle: 'element', icon: 'element' }, 'the handle is a real drag source and the document handler does not cancel it');
    assert.deepEqual(dragged.marks, { before: true, after: false, accepted: true, others: 1 }, 'the line above A shows where C would land');
    fs.writeFileSync(path.join(screenshotRoot, 'YAAM-queue-reorder.png'), (await win.webContents.capturePage()).toPNG());
    const result = await page(`(async () => {
      const { transfer, source, target, rect, start, id } = window.__drag;
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: rect.left + 40, clientY: rect.top + 2 }));
      source.querySelector('.chat-queue-handle')?.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
      await fixture.settle();
      const rows = () => [...document.querySelectorAll('.chat-queue-item')];
      const afterDrop = { queued: fixture.queued(), marks: document.querySelectorAll('.is-drop-before, .is-drop-after, .is-dragging').length };
      // Drag A (now second) below the last row.
      const second = new DataTransfer(), sourceA = rows()[1], last = rows()[2], lastRect = last.getBoundingClientRect();
      sourceA.querySelector('.chat-queue-handle').dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: second }));
      last.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: second, clientX: lastRect.left + 40, clientY: lastRect.bottom - 2 }));
      const lowerMark = last.classList.contains('is-drop-after');
      last.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: second, clientX: lastRect.left + 40, clientY: lastRect.bottom - 2 }));
      sourceA.querySelector('.chat-queue-handle')?.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: second }));
      await fixture.settle();
      const afterSecond = { queued: fixture.queued(), lowerMark };
      // The arrow keys on a focused handle move the message too, and keep the focus on it.
      const press = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      rows()[2].querySelector('.chat-queue-handle').focus();
      press('ArrowUp'); await fixture.settle();
      const afterKey = { queued: fixture.queued(), focused: document.activeElement?.closest('.chat-queue-item')?.querySelector('.chat-queue-text').textContent };
      press('ArrowUp'); await fixture.settle(); press('ArrowUp'); await fixture.settle();
      const afterKeys = { queued: fixture.queued(), focused: document.activeElement?.closest('.chat-queue-item')?.querySelector('.chat-queue-text').textContent };
      press('ArrowDown'); await fixture.settle();
      const afterDown = { queued: fixture.queued(), focused: document.activeElement?.closest('.chat-queue-item')?.querySelector('.chat-queue-text').textContent };
      await window.YAAMChat.flushPendingState();
      const stored = fixture.data.chats[id].composerState.queue.pending.map(item => item.text);
      fixture.finish(start, 'First answer'); await fixture.until(() => fixture.data.calls.length === start + 2);
      fixture.finish(start + 1, 'Second answer'); await fixture.until(() => fixture.data.calls.length === start + 3);
      fixture.finish(start + 2, 'Third answer'); await fixture.until(() => fixture.data.calls.length === start + 4);
      fixture.finish(start + 3, 'Fourth answer'); await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
      await fixture.settle();
      delete window.__drag;
      return { afterDrop, afterSecond, afterKey, afterKeys, afterDown, stored, inputs: fixture.data.calls.slice(start).map(call => call.input) };
    })()`);
    assert.deepEqual(result.afterDrop, { queued: ['ORDER_C', 'ORDER_A', 'ORDER_B'], marks: 0 });
    assert.deepEqual(result.afterSecond, { queued: ['ORDER_C', 'ORDER_B', 'ORDER_A'], lowerMark: true });
    assert.deepEqual(result.afterKey, { queued: ['ORDER_C', 'ORDER_A', 'ORDER_B'], focused: 'ORDER_A' });
    assert.deepEqual(result.afterKeys, { queued: ['ORDER_A', 'ORDER_C', 'ORDER_B'], focused: 'ORDER_A' }, 'the first row cannot go higher');
    assert.deepEqual(result.afterDown, { queued: ['ORDER_C', 'ORDER_A', 'ORDER_B'], focused: 'ORDER_A' });
    assert.deepEqual(result.stored, ['ORDER_C', 'ORDER_A', 'ORDER_B'], 'the new order is saved with the chat');
    assert.deepEqual(result.inputs, ['ORDER_FIRST', 'ORDER_C', 'ORDER_A', 'ORDER_B'], 'the messages are sent in the new order');
  });

  await test('queue editing retains its visible FIFO slot through completion, saving and JSON recovery', async () => {
    const result = await page(`(async () => {
      await fixture.openMentionChat('queue-edit-fifo');
      const start=fixture.data.calls.length, holds=fixture.data.holds.length;
      fixture.enter('EDIT_ACTIVE'); await fixture.until(()=>fixture.data.calls.length===start+1);
      fixture.enter('EDIT_BEFORE'); fixture.enter('EDIT_ORIGINAL'); fixture.enter('EDIT_AFTER');
      fixture.input('UNRELATED_DRAFT'); fixture.queueAction('EDIT_ORIGINAL','edit');
      fixture.input('EDIT_SAVED');
      const visible=fixture.queued(), marked=document.querySelector('.chat-queue-item.is-editing')?.querySelector('.chat-queue-text').textContent;
      const above=document.getElementById('chat-queue').getBoundingClientRect().bottom<=document.getElementById('chat-input').getBoundingClientRect().top;
      fixture.finish(start,'Active done'); await fixture.until(()=>fixture.data.calls.length===start+2);
      fixture.finish(start+1,'Before done'); await fixture.until(()=>!YAAMChat.active().isRunning);
      await fixture.settle(); await YAAMChat.flushPendingState();
      const waiting={calls:fixture.data.calls.length-start,queue:fixture.queued(),holds:fixture.data.holds.slice(holds).map(x=>x.held),stored:fixture.composerJson('queue-edit-fifo')};
      fixture.enter('EDIT_SAVED'); await fixture.until(()=>fixture.data.calls.length===start+3);
      const draft=document.getElementById('chat-input').value;
      fixture.finish(start+2,'Edited done'); await fixture.until(()=>fixture.data.calls.length===start+4);
      fixture.finish(start+3,'After done'); await fixture.until(()=>!YAAMChat.active().isRunning);
      const inputs=fixture.data.calls.slice(start).map(x=>x.input),released=fixture.data.holds.slice(holds).map(x=>x.held);
      const fresh=await fixture.restoreComposerJson(waiting.stored,'queue-edit-fifo-recovered');
      const recovered=fixture.composerSnapshot(fresh);
      fixture.field(fresh,'chat-queue-edit-cancel').click(); await fixture.settle();
      const canceled=fixture.composerSnapshot(fresh);
      fixture.queueAction('EDIT_ORIGINAL','delete'); fixture.queueAction('EDIT_AFTER','delete');
      return {visible,marked,above,waiting,draft,inputs,released,recovered,canceled};
    })()`);
    assert.deepEqual(result.visible,['EDIT_BEFORE','EDIT_ORIGINAL','EDIT_AFTER']);
    assert.equal(result.marked,'EDIT_ORIGINAL'); assert.equal(result.above,true);
    assert.equal(result.waiting.calls,2); assert.deepEqual(result.waiting.queue,['EDIT_ORIGINAL','EDIT_AFTER']);
    assert.deepEqual(result.waiting.holds,[true], 'the session stays retained while the head is edited');
    assert.equal(result.waiting.stored.composerState.edit.index,0, 'the saved position follows completed predecessors');
    assert.deepEqual(result.inputs,['EDIT_ACTIVE','EDIT_BEFORE','EDIT_SAVED','EDIT_AFTER']);
    assert.equal(result.draft,'UNRELATED_DRAFT'); assert.deepEqual(result.released,[true,false]);
    assert.deepEqual(result.recovered.queue,['EDIT_ORIGINAL','EDIT_AFTER']); assert.equal(result.recovered.text,'EDIT_SAVED');
    assert.equal(result.recovered.editing,true); assert.equal(result.canceled.text,'UNRELATED_DRAFT');
    assert.deepEqual(result.canceled.queue,['EDIT_ORIGINAL','EDIT_AFTER']);
  });

  await test('queue editing can be reordered, deleted or sent immediately without losing the previous draft', async () => {
    const result = await page(`(async () => {
      await fixture.openMentionChat('queue-edit-actions'); const start=fixture.data.calls.length,followups=fixture.data.followups.length;
      fixture.enter('ACTION_ACTIVE'); await fixture.until(()=>fixture.data.calls.length===start+1);
      fixture.enter('ACTION_EDIT'); fixture.enter('ACTION_SECOND'); fixture.enter('ACTION_THIRD');
      fixture.input('ACTION_DRAFT'); fixture.queueAction('ACTION_EDIT','edit'); fixture.input('ACTION_UNSAVED');
      document.querySelector('.chat-queue-item.is-editing .chat-queue-handle').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
      await YAAMChat.flushPendingState();
      const moved={queue:fixture.queued(),index:fixture.composerJson('queue-edit-actions').composerState.edit.index};
      fixture.click('#chat-queue-edit-cancel'); await fixture.settle();
      const canceled={queue:fixture.queued(),draft:document.getElementById('chat-input').value};
      fixture.queueAction('ACTION_EDIT','edit'); fixture.input('ACTION_DELETED'); fixture.queueAction('ACTION_EDIT','delete');
      const removed={queue:fixture.queued(),draft:document.getElementById('chat-input').value,editing:!document.getElementById('chat-queue-edit').classList.contains('hidden')};
      fixture.click('#chat-queue-pause'); fixture.queueAction('ACTION_THIRD','edit'); fixture.input('ACTION_URGENT_EDIT');
      fixture.enter('ACTION_URGENT_EDIT');
      fixture.finish(start,'Active answer');await fixture.until(()=>!YAAMChat.active().isRunning);
      const held={queue:fixture.queued(),calls:fixture.data.calls.length-start};
      fixture.queueAction('ACTION_URGENT_EDIT','send');await fixture.until(()=>fixture.data.calls.length===start+2);
      const forced={queue:fixture.queued(),draft:document.getElementById('chat-input').value,input:fixture.data.calls.at(-1).input,calls:fixture.data.calls.length-start};
      fixture.finish(start+1,'Edited answer');await fixture.until(()=>!YAAMChat.active().isRunning);
      fixture.queueAction('ACTION_SECOND','delete');
      return {moved,canceled,removed,forced,held};
    })()`);
    assert.deepEqual(result.moved,{queue:['ACTION_SECOND','ACTION_EDIT','ACTION_THIRD'],index:1});
    assert.deepEqual(result.canceled,{queue:result.moved.queue,draft:'ACTION_DRAFT'});
    assert.deepEqual(result.removed,{queue:['ACTION_SECOND','ACTION_THIRD'],draft:'ACTION_DRAFT',editing:false});
    assert.deepEqual(result.forced,{queue:['ACTION_SECOND'],draft:'ACTION_DRAFT',input:'ACTION_URGENT_EDIT',calls:2});
    assert.deepEqual(result.held,{queue:['ACTION_SECOND','ACTION_URGENT_EDIT'],calls:1}, 'Send now preserves the explicit freeze');
  });

  await test('a parked chat recovers unchanged rendering after a temporary renderer failure', async () => {
    const source = '<<<YAAM_THINK>>>\nPrivate thought\n<<<END_YAAM_THINK>>>\n\n**Recovered answer**';
    const result = await page(`(async () => {
      const id='chat-rendering-recovery', source=${JSON.stringify(source)}, original=YAAM.renderContentSync;
      let unavailable=true, failedCalls=0, recoveredCalls=0;
      const calls=fixture.data.calls.length;
      YAAM.renderContentSync=payload=>{
        if(payload.op==='output'&&payload.source===source){
          if(unavailable){failedCalls++;return {ok:false,detail:"No module named 'quickjs'"};}
          recoveredCalls++;
        }
        return original(payload);
      };
      try {
        fixture.data.chats[id]={id,title:id,provider:'openai',model:'gpt-5.4',messages:[{id:'recovery-answer',role:'assistant',status:'complete',content:source}]};
        await YAAMChat.openChat(id);
        await fixture.until(()=>document.querySelector('#chat-thread .markdown-render-fallback'));
        const pane=YAAMChat.active(), message=pane.chat.messages[0], input=document.getElementById('chat-input');
        const failedText=document.querySelector('#chat-thread .markdown-render-fallback').textContent;
        fixture.click('#chat-new');await fixture.settle();
        const parked=!input.isConnected;
        unavailable=false;
        await YAAMChat.openChat(id);
        await fixture.until(()=>document.querySelector('#chat-thread strong')?.textContent==='Recovered answer');
        return {failedText,parked,samePane:YAAMChat.active()===pane,sameMessage:pane.chat.messages[0]===message,
          unchanged:message.content===source, fallback:!!document.querySelector('#chat-thread .markdown-render-fallback'),
          activity:document.querySelectorAll('#chat-thread .chat-activity').length,
          failedCalls,recoveredCalls,calls:fixture.data.calls.length-calls};
      } finally {YAAM.renderContentSync=original;}
    })()`);
    assert.equal(result.failedText, source);
    assert.equal(result.parked, true);
    assert.equal(result.samePane, true);
    assert.equal(result.sameMessage, true);
    assert.equal(result.unchanged, true);
    assert.equal(result.fallback, false);
    assert.equal(result.activity, 1);
    assert.ok(result.failedCalls > 0);
    assert.ok(result.recoveredCalls > 0);
    assert.equal(result.calls, 0);
  });

  await test('saved Markdown comparison tables keep prices legible as history resizes', async () => {
    const source = [
      '| Modello | Recensioni online verificate | Punti forti per il purè | Limiti rispetto ai tuoi requisiti | Fascia di prezzo |',
      '| --- | --- | --- | --- | --- |',
      '| **Magimix Cook Expert** | **4,5 – 4,7 / 5** (4,7/5 su Darty con oltre 200 recensioni) | Ciotola a induzione da 3,5 L, tre ciotole per tagliare e tritare, sbattitore per mantecare e modalità Esperto per controllare la consistenza. | Non sbuccia le patate, pesante e costoso. | ~1.200 – 1.400 € |',
      '| **Moulinex i-Companion Touch XL** | 4,6 – 4,7 / 5 | Boccale XL e schermo touch con ricette guidate. | Manca la bilancia integrata. | **~800 – 1.000 €** |',
    ].join('\n');
    const originalSize = win.getContentSize();
    const sidebarStyle = await page("document.documentElement.style.getPropertyValue('--project-sidebar-width')");
    const historyStyle = await page("document.documentElement.style.getPropertyValue('--chat-history-width')");
    try {
      await page(`(async () => {
        const id = 'chat-price-table';
        document.documentElement.style.setProperty('--project-sidebar-width', '240px');
        fixture.data.chats[id] = { id, title: id, provider: 'openai', model: 'gpt-5.4', messages: [
          { role: 'user', content: 'Confronta i modelli.' },
          { role: 'assistant', status: 'complete', content: ${JSON.stringify(source)} },
        ] };
        await YAAMChat.openChat(id);
        await fixture.until(() => document.querySelector('#chat-thread tbody tr:nth-child(2)'));
      })()`);
      async function measure(width, historyWidth) {
        win.setContentSize(width, 800);
        return page(`(async () => {
          const history = document.getElementById('chat-history');
          document.documentElement.style.setProperty('--chat-history-width', '${historyWidth}px');
          await fixture.until(() => innerWidth === ${width} &&
            Math.abs(document.getElementById('project-sidebar').getBoundingClientRect().width - 240) < 0.1 &&
            Math.abs(history.getBoundingClientRect().width - ${historyWidth}) < 0.1);
          const thread = document.getElementById('chat-thread');
          const scroll = thread.querySelector('.markdown-table-scroll');
          const table = scroll.querySelector('table');
          const fragments = (node, word) => {
            const range = document.createRange();
            const start = node.textContent.indexOf(word);
            range.setStart(node.firstChild, start);
            range.setEnd(node.firstChild, start + word.length);
            return range.getClientRects().length;
          };
          const price = table.rows[1].cells[4], header = table.rows[0].cells[4];
          scroll.scrollLeft = scroll.scrollWidth;
          return {
            width: table.getBoundingClientRect().width,
            fragments: [
              fragments(price, '~1.200 – 1.400 €'),
              fragments(table.rows[2].cells[4].querySelector('strong'), '~800 – 1.000 €'),
              fragments(header, 'prezzo'),
            ],
            overflow: scroll.scrollWidth - scroll.clientWidth,
            lastColumnVisible: price.getBoundingClientRect().right <= scroll.getBoundingClientRect().right + 1,
            threadOverflow: thread.scrollWidth - thread.clientWidth,
          };
        })()`);
      }
      const narrow = await measure(900, 268);
      const initial = await measure(1680, 330);
      const expanded = await measure(1680, 220);
      const tableBounds = await page(`(() => {
        const table = document.querySelector('#chat-thread table');
        table.scrollIntoView({ block: 'center' });
        const { x, y, width, height } = table.getBoundingClientRect();
        return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(width), height: Math.ceil(height) };
      })()`);
      fs.writeFileSync(path.join(screenshotRoot, 'YAAM-price-table.png'), (await win.webContents.capturePage(tableBounds)).toPNG());
      const restored = await measure(1680, 330);
      for (const sample of [narrow, initial, expanded, restored]) {
        assert.deepEqual(sample.fragments, [1, 1, 1], 'price ranges and header words stay intact');
        assert.ok(sample.threadOverflow <= 1, 'horizontal scrolling stays inside the table');
        assert.ok(sample.lastColumnVisible, 'the last column can be reached');
      }
      assert.ok(narrow.overflow > 0, 'a narrow pane scrolls the table');
      assert.ok(expanded.width > initial.width + 80, 'the table takes up space released by history');
      assert.ok(expanded.overflow <= 1, 'all columns fit when there is room');
      assert.ok(Math.abs(restored.width - initial.width) <= 1, `restored ${restored.width}, initial ${initial.width}`);
    } finally {
      await page(`document.documentElement.style.setProperty('--project-sidebar-width', ${JSON.stringify(sidebarStyle)});
        document.documentElement.style.setProperty('--chat-history-width', ${JSON.stringify(historyStyle)})`);
      win.setContentSize(...originalSize);
    }
  });

  await test('Modify restores a human composer, preserves its draft and commits once before dispatch', async () => {
    const result = await page(`(${(async () => {
      const { data } = fixture;
      for (const [id, name] of [['old-contact', 'newname'], ['reused-label', 'oldname'], ['another-contact', 'gone']]) {
        data.chats[id] = { id, title: name, identifier: { custom: name }, provider: 'claude', messages: [] };
      }
      const source = { role: 'user', content: '> quote\n\nuse @a.txt @oldname @gone', promptText: 'use @a.txt @oldname @gone',
        chatTargets: [{ id: 'old-contact', identifierLabel: 'oldname', title: 'Contact' }],
        chatMentionRefs: [{ id: 'deleted-contact', identifierLabel: 'gone', title: 'Gone', deleted: true }],
        quotes: ['quote'], attachments: [{ name: 'a.txt', path: '/offline/a.txt' }],
        kb: [{ name: 'memory', kind: 'file', path: '/offline/memory' }] };
      await fixture.openMentionChat('edit-history', { messages: [
        { role: 'user', content: 'prefix' }, { role: 'assistant', content: 'prefix answer' }, source,
        { role: 'assistant', content: 'obsolete response' }, { role: 'user', sender: 'parent', content: 'native assignment' },
        { role: 'user', sourceTransferId: 'legacy-transfer', content: 'transferred' }
      ] });
      const originalMethods = { saveChat: YAAM.saveChat, closeChatSession: YAAM.closeChatSession, runChat: YAAM.runChat };
      const previousKb = data.kb;
      const turnKb = [{ name: 'turn.md', kind: 'file', path: '/offline/turn.md' }];
      const globalKb = [{ name: 'global.md', kind: 'file', path: '/offline/global.md' }];
      const menu = (selector, index = 0) => {
        const row = document.querySelectorAll('#chat-thread ' + selector)[index];
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        return document.querySelector('#chat-media-menu [data-chat-media-action="modify"]');
      };
      try {
        const before = data.calls.length, closed = [], events = [];
        fixture.enter('ongoing reply');
        await fixture.until(() => data.calls.length === before + 1);
        fixture.input('my unsent draft');
        const excluded = ['.chat-msg--assistant', '.chat-msg--parent'].map(selector => Boolean(menu(selector)));
        excluded.push(Boolean(menu('.chat-msg--user', 2)));
        const action = menu('.chat-msg--user', 1);
        const menuLabel = action.textContent, icon = getComputedStyle(action.firstElementChild).maskImage;
        action.click();
        const input = document.getElementById('chat-input');
        const restored = { text: input.value, files: fixture.renameDraft().files, quotes: fixture.quotes(),
          marked: Boolean(document.querySelector('#chat-thread .chat-msg--user.is-editing-message')) };
        fixture.input('cancel this');
        fixture.click('#chat-queue-edit-cancel');
        const cancelled = input.value;
        menu('.chat-msg--user', 1).click();
        data.kb = turnKb;
        fixture.click('#chat-kb-add');
        let attempts = 0, release;
        YAAM.closeChatSession = async id => {
          if (id !== 'edit-history') return originalMethods.closeChatSession?.(id) ?? {ok:true};
          closed.push(id); events.push('close'); return { ok: true };
        };
        YAAM.runChat = payload => { events.push('dispatch'); return originalMethods.runChat(payload); };
        let snapshot;
        YAAM.saveChat = async chat => {
          if (!chat.messageEdit?.rewind) {
            const result = await originalMethods.saveChat(chat);
            if (chat.preDispatchEntry === snapshot?.messages.at(-1)?.queueEntryId && chat.preDispatchEntry) events.push('checkpoint');
            return result;
          }
          events.push('commit');
          if (++attempts === 1) return { ok: false, detail: 'legacy checkpoint unavailable' };
          snapshot = structuredClone(chat);
          await new Promise(resolve => { release = resolve; });
          const state = { tasks: [{ id: 'keep', text: 'Restored task', done: false }], tasksRevision: 27, permissionMode: 'claude:plan',
            providerSession: null, compaction: null, subagents: null, title: 'Rewound title', correspondence: [],
            kb: globalKb, messageDeletionVersion: chat.messageEdit.version, contextInvalidated: true };
          const { messageEdit, ...saved } = chat;
          data.chats[chat.id] = structuredClone({ ...saved, ...state });
          return { ok: true, rewindState: state };
        };
        fixture.enter('  Replacement @a.txt @oldname @gone  ');
        await fixture.until(() => Boolean(document.querySelector('.chat-error')?.textContent.includes('legacy checkpoint unavailable')));
        const failed = { calls: data.calls.length - before, text: input.value,
          history: YAAMChat.active().chat.messages.map(message => message.content) };
        fixture.click('#chat-send');
        await fixture.until(() => Boolean(release));
        fixture.enter('  Replacement @a.txt @oldname @gone  ');
        const beforeCommit = data.calls.length - before;
        release();
        await fixture.until(() => data.calls.length === before + 2);
        const request = data.calls.at(-1), active = YAAMChat.active().chat;
        const rows = active.messages.map(m => m.role);
        const taskVisible = document.getElementById('chat-tasks').textContent.includes('Restored task');
        fixture.finish(before + 1, 'regenerated');
        await fixture.until(() => !document.getElementById('chat-send').classList.contains('is-stop'));
        return { restored, excluded, cancelled, menuLabel, icon, failed, attempts, events, closed, beforeCommit,
          original: snapshot.messageEdit.rewind.original, index: snapshot.messageEdit.rewind.index,
          snapshotRows: snapshot.messages.map(m => m.role), user: snapshot.messages.at(-1), rows, request,
          globalKb: active.kb, persistedKb: data.chats[active.id].kb,
          composerKb: [...document.querySelectorAll('#chat-kb-list .chat-kb-item-name')].map(item => item.title),
          taskVisible, title: active.title, draft: input.value, aborts: data.aborts.includes(data.calls[before].requestId) };
      } finally { Object.assign(YAAM, originalMethods); data.kb = previousKb; }
    }).toString()})()`);
    assert.equal(result.menuLabel, 'Modifica');
    assert.match(result.icon, /edit\.png/);
    assert.deepEqual(result.excluded, [false, false, false]);
    assert.deepEqual(result.restored, { text: 'use @a.txt @oldname @gone', files: ['a.txt'], quotes: ['"quote"'], marked: true });
    assert.equal(result.cancelled, 'my unsent draft');
    assert.equal(result.failed.calls, 1);
    assert.equal(result.failed.text, '  Replacement @a.txt @oldname @gone  ');
    assert.ok(result.failed.history.includes('obsolete response'));
    assert.ok(result.aborts);
    assert.equal(result.beforeCommit, 1);
    assert.equal(result.attempts, 2);
    assert.deepEqual(result.events, ['close', 'commit', 'close', 'commit', 'checkpoint', 'dispatch']);
    assert.equal(result.index, 2);
    assert.equal(result.original.promptText, 'use @a.txt @oldname @gone');
    assert.deepEqual(result.snapshotRows, ['user', 'assistant', 'user']);
    assert.deepEqual(result.rows, ['user', 'assistant', 'user', 'assistant']);
    assert.ok(result.user.queueEntryId);
    const turnKb = [{ name: 'turn.md', kind: 'file', path: '/offline/turn.md' }];
    const globalKb = [{ name: 'global.md', kind: 'file', path: '/offline/global.md' }];
    assert.deepEqual(result.user.kb, turnKb);
    assert.deepEqual(result.request.currentKb, turnKb);
    assert.deepEqual(result.request.kb, [...globalKb, ...turnKb]);
    assert.deepEqual(result.globalKb, globalKb);
    assert.deepEqual(result.persistedKb, globalKb);
    assert.deepEqual(result.composerKb, [globalKb[0].path]);
    assert.equal(result.user.composerMessage.text, '  Replacement @a.txt @oldname @gone  ');
    assert.deepEqual(result.user.composerMessage.attachmentPaths, ['/offline/a.txt']);
    assert.deepEqual(result.request.chatMentionTargets, ['old-contact']);
    assert.equal(result.user.chatTargets[0].identifierLabel, 'oldname');
    assert.ok(result.user.composerMessage.chatMentionRefs.some(item => item.id === 'deleted-contact' && item.deleted));
    assert.doesNotMatch(result.request.prompt, /obsolete response|ongoing reply|native assignment|transferred/);
    assert.match(result.request.prompt, /prefix answer/);
    assert.equal(result.request.prompt.match(/Replacement/g)?.length, 1);
    assert.equal(result.request.tasks[0].id, 'keep');
    assert.equal(result.request.permissionMode, 'claude:plan');
    assert.ok(result.taskVisible);
    assert.equal(result.title, 'Rewound title');
    assert.equal(result.draft, 'my unsent draft');
  });

  await test('Modify retires an open child pane and preserves an explicitly selected permission preset', async () => {
    const result = await page(`(${(async () => {
      const { data } = fixture, id = 'edit-parent-child';
      const child = { id: 'discarded-child', title: 'Discarded child', titleSource: 'reported', input: 'Child input',
        output: 'Child output', status: 'completed' };
      await fixture.openMentionChat(id, { messages: [
        { role: 'user', content: 'first version', queueEntryId: 'original-queue-id' },
        { role: 'assistant', status: 'complete', content: 'old answer', subagents: [child] }
      ] });
      fixture.click('#chat-subagents .chat-subagent');
      await fixture.until(() => YAAMChat.active().chat.subagentOrigin?.id === child.id);
      const childPane = YAAMChat.active().root, childId = YAAMChat.active().id;
      const parentPane = await fixture.splitChat(id, childPane, 'right');
      const oldSave = YAAM.saveChat, oldClose = YAAM.closeChatSession;
      let replacement;
      try {
        YAAM.closeChatSession = async () => ({ ok: true });
        YAAM.saveChat = async chat => {
          if (!chat.messageEdit?.rewind) return oldSave(chat);
          replacement = chat.messages.at(-1);
          const { messageEdit, ...saved } = chat;
          const state = { messageDeletionVersion: messageEdit.version, tasks: null, subagents: null,
            permissionMode: 'claude:manual', deletedSubagents: [child.id], deletedSubagentContinuations: [childId] };
          data.chats[id] = structuredClone({ ...saved, ...state });
          delete data.chats[childId];
          return { ok: true, rewindState: state };
        };
        parentPane.querySelector('.chat-msg--user').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        fixture.click('#chat-media-menu [data-chat-media-action="modify"]');
        const mode = fixture.field(parentPane, 'chat-permission-mode');
        mode.value = 'plan';
        mode.dispatchEvent(new Event('change', { bubbles: true }));
        const index = data.calls.length;
        fixture.enter('second version');
        await fixture.until(() => data.calls.length === index + 1);
        fixture.finish(index, 'new result');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return { visible: childPane.isConnected, cached: Boolean(YAAMChat.forConversation(childId)),
          chip: Boolean(parentPane.querySelector('.chat-subagent')), count: fixture.panes().length,
          permission: data.calls[index].permissionMode, queueId: replacement.queueEntryId,
          childContext: data.calls[index].subagentSummaries, userCount: YAAMChat.active().chat.messages.filter(m => m.role === 'user').length };
      } finally { YAAM.saveChat = oldSave; YAAM.closeChatSession = oldClose; }
    }).toString()})()`);
    assert.deepEqual([result.visible, result.cached, result.chip], [false, false, false]);
    assert.equal(result.count, 1);
    assert.equal(result.userCount, 1);
    assert.notEqual(result.queueId, 'original-queue-id');
    assert.equal(result.permission, 'claude:plan');
    assert.deepEqual(result.childContext, []);
  });

  await test('ordinary turns and immediate follow-ups wait for storage before provider dispatch', async () => {
    const result = await page(`(${(async () => {
      const { data } = fixture, id = 'checkpoint-followup';
      await fixture.openMentionChat(id, { identifier: { word: 'coffee', suffix: '1' },
        messages: [{ role: 'user', content: 'already saved' }, { role: 'assistant', status: 'complete', content: 'old answer' }] });
      const oldSave = YAAM.saveChat;
      let release, block = true;
      YAAM.saveChat = async chat => {
        if (block && chat.id === id) { block = false; await new Promise(resolve => { release = resolve; }); }
        return oldSave(chat);
      };
      try {
        const requests = data.calls.length, follows = data.followups.length;
        fixture.enter('regular turn');
        await fixture.until(() => Boolean(release));
        const ordinaryBlocked = data.calls.length === requests;
        release();
        await fixture.until(() => data.calls.length === requests + 1);
        fixture.enter('immediate follow-up');
        await fixture.until(() => fixture.queued().includes('immediate follow-up'));
        release = null; block = true;
        fixture.queueAction('immediate follow-up', 'send');
        await fixture.until(() => Boolean(release));
        const followupBlocked = data.followups.length === follows;
        release();
        await fixture.until(() => data.followups.length === follows + 1);
        fixture.finish(requests, 'finished');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return { ordinaryBlocked, followupBlocked, users: YAAMChat.active().chat.messages.filter(m => m.role === 'user').map(m => m.content) };
      } finally { YAAM.saveChat = oldSave; }
    }).toString()})()`);
    assert.deepEqual(result, { ordinaryBlocked: true, followupBlocked: true, users: ['already saved', 'regular turn', 'immediate follow-up'] });
  });

  await test('native child follow-ups carry the committed generation, active entry and task checkpoint before acknowledgement', async () => {
    const result = await page(`(${(async () => {
      const { data } = fixture, id = 'edit-native-parent';
      const child = { id: 'native-checkpoint', title: 'Child', titleSource: 'reported', input: 'Child assignment',
        output: 'Initial result', status: 'waiting' };
      await fixture.openMentionChat(id, { messages: [{ role: 'user', content: 'Parent prompt' },
        { role: 'assistant', status: 'complete', content: 'Assigned', subagents: [child] }] });
      fixture.click('#chat-subagents .chat-subagent');
      await fixture.until(() => YAAMChat.active().chat.subagentOrigin?.id === child.id);
      const owner = YAAMChat.active().chat, childId = owner.id;
      owner.tasks = [{ id: 'child-task', text: 'Child task', done: false }];
      owner.messageDeletionVersion = 'fixture-child-generation';
      const controls = [], before = data.calls.length, oldControl = YAAM.controlSubagent;
      YAAM.controlSubagent = async payload => {
        controls.push(structuredClone(payload));
        return { ok: true, accepted: true };
      };
      try {
        fixture.enter('child turn');
        await fixture.until(() => controls.length === 1);
        fixture.enter('child immediate');
        await fixture.until(() => fixture.queued().includes('child immediate'));
        fixture.queueAction('child immediate', 'send');
        await fixture.until(() => controls.length === 2 && !fixture.queued().includes('child immediate'));
        fixture.click('#chat-send');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return { first: controls[0], followup: controls[1], childId, otherDispatches: data.calls.length - before };
      } finally { YAAM.controlSubagent = oldControl; }
    }).toString()})()`);
    assert.equal(result.otherDispatches, 0);
    assert.equal(result.followup.childConversationId, result.childId);
    assert.equal(result.followup.messageDeletionVersion, 'fixture-child-generation');
    assert.equal(result.followup.activeEntry, result.first.sourceQueueEntryId);
    assert.equal(result.followup.sourceQueueEntryId, result.followup.messageId);
    assert.equal(result.followup.immediate, true);
    assert.equal(result.followup.tasks[0].id, 'child-task');
  });

  await test('Modify round-trips through isolated chat storage and regenerates from the committed prefix', async () => {
    const result = await page(`(${(async () => {
      const { data } = fixture, id = 'chat-edit-storage';
      await fixture.openMentionChat(id);
      const oldSave = YAAM.saveChat, oldClose = YAAM.closeChatSession;
      let receipt;
      try {
        YAAM.closeChatSession = async () => ({ ok: true });
        YAAM.saveChat = async chat => {
          if (chat.id !== id) return oldSave(chat);
          const result = await YAAMRenderingFixture.persistChat(chat, { checkpoint: true });
          if (chat.messageEdit?.rewind) receipt = result;
          if (result?.ok) data.chats[id] = (await YAAMRenderingFixture.loadChat(id)).chat;
          return result;
        };
        const index = data.calls.length;
        fixture.enter('  Original wording  ');
        await fixture.until(() => data.calls.length === index + 1 || Boolean(document.querySelector('#chat-thread .chat-error')));
        if (data.calls.length === index) throw new Error(document.querySelector('#chat-thread .chat-error').innerText);
        fixture.finish(index, 'Superseded response');
        await fixture.until(() => !YAAMChat.active().isRunning);
        const before = (await YAAMRenderingFixture.loadChat(id)).chat.messages[0];
        document.querySelector('#chat-thread .chat-msg--user').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        fixture.click('#chat-media-menu [data-chat-media-action="modify"]');
        const restored = document.getElementById('chat-input').value;
        fixture.enter('  Revised wording  ');
        await fixture.until(() => Boolean(receipt));
        if (!receipt.ok) throw new Error(JSON.stringify(receipt));
        await fixture.until(() => data.calls.length === index + 2);
        fixture.finish(index + 1, 'Fresh response');
        await fixture.until(() => !YAAMChat.active().isRunning);
        const after = (await YAAMRenderingFixture.loadChat(id)).chat;
        return { restored, beforeId: before.queueEntryId, after: after.messages.map(m => [m.role, m.content, m.queueEntryId]),
          originalText: after.messages[0].composerMessage.text, version: after.messageDeletionVersion,
          payload: data.calls[index + 1], receiptVersion: receipt.rewindState.messageDeletionVersion };
      } finally { YAAM.saveChat = oldSave; YAAM.closeChatSession = oldClose; }
    }).toString()})()`);
    assert.equal(result.restored, '  Original wording  ');
    assert.equal(result.originalText, '  Revised wording  ');
    assert.deepEqual(result.after.map(row => row.slice(0, 2)), [['user', 'Revised wording'], ['assistant', 'Fresh response']]);
    assert.notEqual(result.beforeId, result.after[0][2]);
    assert.equal(result.after[0][2], result.after[1][2]);
    assert.equal(result.version, result.receiptVersion);
    assert.equal(result.payload.messageDeletionVersion, result.version);
    assert.doesNotMatch(result.payload.prompt, /Original wording|Superseded response/);
    assert.equal(result.payload.prompt.match(/Revised wording/g)?.length, 1);
  });

  await test('Message versions show each revision and use the latest answer in the next turn', async () => {
    const result = await page('(' + (async () => {
      await fixture.openMentionChat('chat-version-history');
      const index = fixture.data.calls.length;
      fixture.enter('Conta le lettere');
      await fixture.until(() => fixture.data.calls.length === index + 1);
      const versions = ['**bozza grezza**\n\n' + 'Un paragrafo della risposta.\n\n'.repeat(100),
        'conteggio provvisorio', 'sei lettere'];
      const times = ['2026-12-09T10:11:12.123Z', '2026-12-09T10:11:12.456Z', '2026-12-09T10:11:13.234Z'];
      fixture.emit(index, versions[0], { answer: true });
      for (let i = 1; i < versions.length; i++) {
        fixture.emit(index, '', { stream: 'message_edit', content: versions[i], answer: versions[i],
          messageVersions: versions.slice(0, i + 1), messageVersionTimes: times.slice(0, i + 1) });
      }
      await fixture.until(() => document.querySelector('.chat-version-button'));
      const during = document.querySelector('#chat-thread').innerText;
      fixture.click('.chat-version-button');
      const menu = document.querySelector('.chat-version-menu:popover-open');
      const rows = [...menu.children];
      const onlyTimes = rows.every(row => row.children.length === 1 && row.textContent === row.querySelector('time')?.textContent);
      const stamps = rows.map(row => row.firstElementChild.dateTime);
      const anchor = document.querySelector('.chat-version-button').getBoundingClientRect();
      const rect = menu.getBoundingClientRect();
      const anchored = rect.left <= anchor.right && rect.right >= anchor.left &&
        Math.min(Math.abs(rect.top - anchor.bottom), Math.abs(rect.bottom - anchor.top)) < 12;
      rows[0].click();
      const bubble = document.querySelector('.chat-msg--assistant .chat-bubble');
      const formatted = bubble.querySelector('strong')?.textContent;
      const expanded = bubble.innerText.length > 2000;
      const animated = matchMedia('(prefers-reduced-motion: reduce)').matches || bubble.getAnimations().length > 0;
      fixture.emit(index, '!', { answer: true });
      await fixture.settle();
      const stillReading = bubble.innerText.startsWith('bozza grezza');
      fixture.finish(index, versions[2], { contextAnswer: versions[2], messageVersions: versions, messageVersionTimes: times });
      await fixture.until(() => !YAAMChat.active().isRunning);
      await fixture.until(() => document.querySelector('.chat-version-button.is-historical'));
      fixture.enter('Ripeti il conteggio');
      await fixture.until(() => fixture.data.calls.length === index + 2);
      const prompt = fixture.data.calls[index + 1].prompt;
      fixture.finish(index + 1, 'OK');
      await fixture.until(() => !YAAMChat.active().isRunning);
      return { stamps, onlyTimes, anchored, formatted, expanded, animated, stillReading, during, prompt };
    }).toString() + ')()');
    assert.deepEqual(result.stamps, ['2026-12-09T10:11:12.123Z', '2026-12-09T10:11:12.456Z', '2026-12-09T10:11:13.234Z']);
    assert.equal(result.formatted, 'bozza grezza');
    for (const key of ['onlyTimes', 'anchored', 'expanded', 'animated', 'stillReading']) assert.ok(result[key], key);
    for (const text of [result.during, result.prompt]) {
      assert.ok(text.includes('sei lettere'));
      assert.ok(!text.includes('bozza grezza') && !text.includes('conteggio provvisorio'));
    }
  });

  await test('Message versions open below the avatar beside the bubble in wide and narrow panes', async () => {
    const size = win.getContentSize();
    try {
      await page(`fixture.openMentionChat('chat-version-placement', {messages: [{
        role: 'assistant', status: 'complete', content: 'In banana ci sono tre vocali, tutte a.',
        provider: 'openai', model: 'gpt-6.2-astra', effort: 'ultra', sentAt: '2026-12-09T12:34:58Z',
        messageVersions: ['Conto le vocali.', 'Le vocali sono tre.', 'In banana ci sono tre vocali, tutte a.'],
        messageVersionTimes: ['2026-12-09T12:34:56.123Z', '2026-12-09T12:34:57.456Z', '2026-12-09T12:34:58.789Z']
      }]})`);
      for (const [width, wide] of [[1440, true], [720, false]]) {
        win.setContentSize(width, 800);
        const layout = await page(`(async () => {
          const button = document.querySelector('#chat-thread .chat-version-button');
          const msg = button.closest('.chat-msg');
          const avatar = msg.querySelector('.chat-avatar');
          await fixture.until(() => !!avatar.offsetWidth === ${wide});
          button.scrollIntoView({block:'center'});
          button.click();
          const rect = element => element.getBoundingClientRect().toJSON();
          const menu = button.popoverTargetElement;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const item = menu.firstElementChild.getBoundingClientRect();
          const result = { button: rect(button), avatar: rect(avatar), menu: rect(menu),
            head: rect(msg.querySelector('.chat-message-head')),
            menuVisible: menu.contains(document.elementFromPoint(item.left + item.width / 2, item.top + item.height / 2)),
            bubble: rect(msg.querySelector('.chat-bubble')), inHeader: !!button.closest('.chat-message-head'),
            visible: document.elementFromPoint(rect(button).x + rect(button).width / 2,
              rect(button).y + rect(button).height / 2)?.closest('button') === button };
          return result;
        })()`);
        const { button, avatar, menu, bubble } = layout;
        assert.ok(layout.visible && layout.menuVisible && !layout.inHeader);
        assert.ok(button.right <= bubble.left && button.top >= bubble.top && button.top < bubble.top + 16);
        assert.ok(menu.top >= button.bottom && menu.top <= button.bottom + 8);
        assert.ok(Math.abs(menu.right - button.right) <= 1 && menu.left >= 0);
        if (wide) {
          assert.ok(button.top >= avatar.bottom);
          assert.ok(Math.abs((button.left + button.right - avatar.left - avatar.right) / 2) <= 1);
          const x = Math.floor(menu.left - 10), y = Math.floor(avatar.top - 10);
          const bounds = { x, y, width: Math.ceil(Math.max(layout.head.right, bubble.right) - x + 12), height: Math.ceil(Math.max(menu.bottom, bubble.bottom) - y + 12) };
          fs.writeFileSync(path.join(screenshotRoot, 'YAAM-message-versions.png'), (await win.webContents.capturePage(bounds)).toPNG());
        }
        await page("document.querySelector('.chat-version-menu:popover-open').hidePopover()");
      }
    } finally { win.setContentSize(...size); }
  });

  await test('Message versions are visible when opening a saved reply to another chat', async () => {
    const result = await page('(' + (async () => {
      const disk = YAAMRenderingFixture;
      const id = 'chat-saved-message-versions';
      const versions = ['Conto le vocali.', 'Seconda, quarta e sesta posizione.', 'Tre vocali.'];
      const answer = { role: 'assistant', status: 'complete', queueEntryId: 'mail-example',
        sentAt: '2026-12-09T12:34:56Z',
        inReplyToTransferId: 'example', content: versions[2], contextAnswer: versions[2], messageVersions: versions };
      const saved = await disk.persistChat({ id, title: 'Esempio', provider: 'claude', messages: [
        { role: 'assistant', status: 'complete', content: 'Risposta precedente.' }, answer
      ] });
      if (!saved.ok) throw new Error(JSON.stringify(saved));
      const { chat } = await disk.loadChat(id);
      await fixture.openMentionChat(id, chat);
      const thread = document.getElementById('chat-thread');
      const buttons = thread.querySelectorAll('.chat-version-button');
      const button = buttons[0];
      if (!button?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
        throw new Error('Missing visible version control on the saved reply');
      }
      const mask = getComputedStyle(button, '::before').maskImage;
      const icon = new Image();
      icon.src = mask.match(/^url\("(.*)"\)$/)?.[1] || '';
      await icon.decode();
      button.click();
      const menu = button.popoverTargetElement;
      const legacy = [...menu.children].map(node => node.textContent);
      const finalTime = menu.lastElementChild.querySelector('time')?.dateTime;
      const bubble = button.closest('.chat-msg').querySelector('.chat-bubble');
      const history = [];
      for (let i = 0; i < versions.length; i++) {
        if (i) button.click();
        menu.children[i].click();
        history.push(bubble.innerText.trim());
      }
      button.click();
      menu.firstElementChild.click();
      const pane = thread.closest('.chat-pane');
      await fixture.openSearch(pane);
      await fixture.searchFor(pane, versions[0], 'Nessun risultato');
      await fixture.searchFor(pane, versions[2], '1 / 1');
      await fixture.closeSearch(pane);
      return { controls: buttons.length, text: button.innerText, label: button.getAttribute('aria-label'), iconWidth: icon.naturalWidth,
        message: thread.querySelector('.chat-version-button').closest('.chat-msg').querySelector('.chat-bubble').innerText.trim(), history, legacy, finalTime };
    }).toString() + ')()');
    assert.equal(result.controls, 1);
    assert.equal(result.text, '');
    assert.ok(result.label.trim().length);
    assert.ok(result.iconWidth > 0);
    assert.ok(result.legacy.slice(0, 2).every((text, i) => text.includes(String(i + 1)) && !text.includes('vocali')));
    assert.equal(result.finalTime, '2026-12-09T12:34:56Z');
    assert.equal(result.message, 'Tre vocali.');
    assert.deepEqual(result.history, ['Conto le vocali.', 'Seconda, quarta e sesta posizione.', 'Tre vocali.']);
  });

  await test('a restored Antigravity draft survives a lost connection and sends once after automatic recovery', async () => {
    const result = await page(`(async () => {
      const settings = YAAM.getSettingsSync, list = YAAM.listProviderModels;
      const model = 'gemini-4-neon-high', id = 'retry-saved-catalog';
      const draft = {provider:'antigravity',model,effort:'high',text:'Controlla questa versione di eval.',kb:[],attachments:[],quotes:[]};
      const initialCalls = fixture.data.calls.length;
      let fail;
      try {
        YAAM.getSettingsSync = () => ({...settings(),connectors:{...settings().connectors,antigravity:'connected'}});
        YAAM.listProviderModels = async provider => provider !== 'antigravity' ? list(provider)
          : !fail ? new Promise(resolve => { fail = resolve; })
          : {ok:true,defaultModel:'other',models:[{id:'other',efforts:[]},{id:model,efforts:['low','medium','high']}]};
        fixture.data.chats[id] = {id,title:id,provider:'grok',model:'',effort:'',messages:[{role:'user',content:'Messaggio precedente'}],
          composerState:{version:1,draft,queue:{paused:false,pending:[]}}};
        YAAMChat.show();
        await fixture.until(() => document.querySelector('[data-chat-id="'+id+'"] .chat-history-open'));
        fixture.click('[data-chat-id="'+id+'"] .chat-history-open');
        await fixture.until(() => Boolean(fail));
        fixture.setOffline(true);
        fail({ok:false,errorKey:'Not logged in.'});
        await fixture.settle();
        const blocked = document.getElementById('chat-send').disabled && document.getElementById('chat-input').disabled
          && !document.getElementById('chat-offline').hidden && !document.getElementById('chat-catalog-error');
        fixture.setOffline(false);
        await fixture.until(() => !document.getElementById('chat-send').disabled);
        fixture.click('#chat-send');
        await fixture.until(() => fixture.data.calls.length === initialCalls+1);
        const request = fixture.data.calls[initialCalls];
        fixture.finish(initialCalls,'Risposta');
        await fixture.until(() => !YAAMChat.active().isRunning);
        return {blocked,provider:request.provider,model:request.model,effort:request.effort,text:request.sourceText};
      } finally { fixture.setOffline(false); YAAM.getSettingsSync = settings; YAAM.listProviderModels = list; }
    })()`);
    assert.deepEqual(result, {blocked:true,provider:'antigravity',model:'gemini-4-neon-high',effort:'high',text:'Controlla questa versione di eval.'});
  });

  await test('network loss freezes an automatic queue without losing the draft, manual pauses or Stop', async () => {
    const result = await page(`(async () => {
      const settings = YAAM.getSettingsSync, list = YAAM.listProviderModels;
      const get = name => document.getElementById('chat-' + name);
      const start = fixture.data.calls.length;
      try {
        YAAM.getSettingsSync = () => ({ ...settings(), connectors:{openai:'connected'} });
        YAAM.listProviderModels = async () => ({ok:true,defaultModel:'gpt-one',models:[{id:'gpt-one',efforts:[]}]});
        await fixture.openMentionChat('internet-queue', {provider:'openai',model:'gpt-one',effort:''});
        fixture.enter('first');
        await fixture.until(() => fixture.data.calls.length === start+1);
        fixture.enter('second');
        fixture.input('draft');
        fixture.setOffline(true);
        const stopped = !get('send').disabled && get('send').classList.contains('is-stop');
        const blocked = get('input').disabled && get('enqueue').disabled && get('schedule-button').disabled &&
          document.querySelector('.chat-queue-icon--send').parentElement.disabled;
        const rejected = !YAAMChat.active().enqueueBroadcast({text:'must not send'}).ok;
        fixture.finish(start, 'one');
        await fixture.until(() => !YAAMChat.active().isRunning);
        await fixture.settle();
        const pending = fixture.queued(), count = fixture.data.calls.length - start;
        fixture.setOffline(false);
        await fixture.until(() => fixture.data.calls.length === start+2);
        fixture.enter('third');
        fixture.input('untouched');
        fixture.setOffline(true);
        fixture.click('#chat-send');
        await fixture.until(() => !YAAMChat.active().isRunning);
        fixture.setOffline(false);
        await fixture.settle();
        const held = get('queue-pause').getAttribute('aria-pressed') === 'true';
        const paused = fixture.queued();
        fixture.queueAction('third', 'delete');
        return {stopped, blocked, rejected, pending, count, held, paused, draft:get('input').value,
          sent:fixture.data.calls.slice(start).map(item=>item.sourceText)};
      } finally { fixture.setOffline(false); YAAM.getSettingsSync = settings; YAAM.listProviderModels = list; }
    })()`);
    assert.deepEqual(result, {stopped:true,blocked:true,rejected:true,pending:['second'],count:1,held:true,
      paused:['third'],draft:'untouched',sent:['first','second']});
  });

  await test('a message scheduled before losing Internet is dispatched exactly once after recovery', async () => {
    const result = await page(`(async () => {
      const settings = YAAM.getSettingsSync, list = YAAM.listProviderModels;
      const start = fixture.data.calls.length;
      try {
        YAAM.getSettingsSync = () => ({ ...settings(), connectors:{openai:'connected'} });
        YAAM.listProviderModels = async () => ({ok:true,defaultModel:'gpt-one',models:[{id:'gpt-one',efforts:[]}]});
        fixture.setOffline(true);
        await fixture.openMentionChat('internet-scheduled', {provider:'openai',model:'gpt-one',effort:'',
          composerState:{version:1,draft:{provider:'openai',model:'gpt-one',effort:'',text:'draft'},
            scheduled:[{id:'due',provider:'openai',model:'gpt-one',text:'scheduled',sendAt:new Date(Date.now()-1000).toISOString()}]}});
        await fixture.settle();
        const held = fixture.data.calls.length === start && document.getElementById('chat-input').disabled;
        fixture.setOffline(false);
        await fixture.until(() => fixture.data.calls.length === start+1);
        fixture.finish(start, 'done');
        await fixture.until(() => !YAAMChat.active().isRunning);
        fixture.setOffline(true); fixture.setOffline(false);
        await fixture.settle();
        return {held,sent:fixture.data.calls.slice(start).map(item=>item.sourceText),draft:document.getElementById('chat-input').value};
      } finally { fixture.setOffline(false); YAAM.getSettingsSync = settings; YAAM.listProviderModels = list; }
    })()`);
    assert.deepEqual(result, {held:true,sent:['scheduled'],draft:'draft'});
  });

  await test('source citations stay inline during streaming and open their cited targets', async () => {
    const markdown = 'Prima frase. [Archivio](<https://example.org/studi/1> "yaam-source:web")\n\n' +
      '- Secondo dato. [Rapporto](<kb/Rapporto annuale.md> "yaam-source:kb") [Catalogo](<mcp:dati/cerca> "yaam-source:mcp")';
    const result = await page(`(async () => {
      fixture.click('#chat-new');
      await fixture.until(() => !document.getElementById('chat-model').disabled);
      const index = fixture.data.calls.length;
      fixture.enter('Consulta le fonti');
      await fixture.until(() => fixture.data.calls.length > index);
      fixture.emit(index, ${JSON.stringify(markdown)});
      const selector = '.chat-bubble-assistant .markdown-source-citation';
      await fixture.until(() => document.querySelectorAll(selector).length === 3);
      fixture.finish(index);
      await fixture.until(() => !YAAMChat.active().isRunning);
      const [web, kb, mcp] = document.querySelectorAll(selector);
      const count = fixture.data.linksOpened.length;
      web.click();
      kb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await fixture.until(() => fixture.data.linksOpened.length === count + 2);
      return { paragraph: web.parentElement.textContent, item: kb.closest('li').textContent,
        tool: mcp.title, links: fixture.data.linksOpened.slice(count), radius: getComputedStyle(web).borderRadius };
    })()`);
    assert.equal(result.paragraph, 'Prima frase. Archivio');
    assert.equal(result.item, 'Secondo dato. Rapporto Catalogo');
    assert.equal(result.tool, 'dati/cerca');
    assert.deepEqual(result.links, ['https://example.org/studi/1', 'kb/Rapporto annuale.md']);
    assert.equal(result.radius, '999px');
  });

  await test('no application or promise errors occurred', async () => assert.deepEqual(await page('fixture.data.errors'), []));
  fs.writeFileSync(screenshotPath, (await win.webContents.capturePage()).toPNG());
  process.stdout.write(`SCREENSHOT ${screenshotPath}\n`);
  const reportPath = path.join(screenshotRoot, 'YAAM-chat-ui-results.json');
  fs.writeFileSync(reportPath, JSON.stringify({ failures, screenshotPath, thinkingScreenshotPath }, null, 2));
  win.destroy();
  stopContentRenderer();
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(failures.length ? 1 : 0);
}
main().catch(async error => {
  process.stderr.write(`${error.stack}\n`);
  if (win && !win.isDestroyed()) {
    try { fs.writeFileSync(screenshotPath, (await win.webContents.capturePage()).toPNG()); } catch {}
    win.destroy();
  }
  stopContentRenderer();
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(1);
});
