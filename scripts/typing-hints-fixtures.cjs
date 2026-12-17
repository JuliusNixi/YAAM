// Paid probes and their scoring use only synthetic data. The answer key
// stays in the test process. Mark any full phrase repeated from history
// explicitly, so recall can be reported separately from other completions.
const suites = {
  report: {
    historyRecall: ["phrase"],
    messages: [
      { role: "user", content: "Preparo un resoconto delle vendite di settembre. Nel grafico confrontiamo Milano e Torino. Il titolo scelto è Vendite per regione. Il pulsante di esportazione si chiama Esporta in PDF." },
      { role: "assistant", status: "complete", content: "La tabella contiene le colonne Regione, Fatturato e Margine. Per il confronto tra Milano e Torino userò un grafico a barre.",
        subagents: [{ id: "review", title: "Revisione del foglio", status: "completed", taskSummary: "Verificare il foglio dei dati.", resultSummary: "Il foglio approvato si chiama Riepilogo trimestrale." }] },
    ],
    tasks: [{ id: "task-intro", text: "Aggiungere la sezione Note metodologiche.", done: false }],
    cases: [
      ["word", "Mostrami il fattur", "Mostrami il fatturato"],
      ["history", "Per il grafico usa il titolo Vendite per", "Per il grafico usa il titolo Vendite per regione"],
      ["phrase", "Il pulsante di esportazione si chiama", "Il pulsante di esportazione si chiama Esporta in PDF"],
      ["assistant", "Ordina la tabella per Regione, Fatturato e", "Ordina la tabella per Regione, Fatturato e Margine"],
      ["task", "Aggiungi la sezione Note meto", "Aggiungi la sezione Note metodologiche"],
      ["child", "Usa il foglio Riepilogo tri", "Usa il foglio Riepilogo trimestrale"],
      ["insert", "Verifica il faturato del mese.", "Verifica il fatturato del mese."],
      ["replace", "Correggi il grafico a burre.", "Correggi il grafico a barre."],
      ["delete", "Aggiorna la tabellla.", "Aggiorna la tabella."],
      ["multiple", "Questa tabellla contiene il faturato di settem", "Questa tabella contiene il fatturato di settembre"],
      ["topic", "Ora cambiamo argomento. Spiegami la fotosint", "Ora cambiamo argomento. Spiegami la fotosintesi"],
      ["complete", "Non cambiare il titolo.", "Non cambiare il titolo."],
    ],
  },
  booking: {
    messages: [
      { role: "user", content: "Sto scrivendo un invito per il laboratorio di fotografia. L'appuntamento è sabato alle 10 in Piazza delle Erbe a Verona. Il punto di ritrovo è la fontana di Madonna Verona." },
      { role: "assistant", status: "complete", content: "Ho preparato una bozza per il laboratorio. Il percorso a piedi si conclude al Ponte di Castelvecchio.",
        subagents: [{ id: "weather", title: "Piano per la pioggia", status: "completed", resultSummary: "Il ritrovo al coperto è nella Biblioteca Civica." }] },
    ],
    tasks: [{ id: "task-schedule", text: "Confermare la visita al Museo degli Affreschi.", done: false }],
    cases: [
      ["word", "Rivediamo insieme il programma del laborat", "Rivediamo insieme il programma del laboratorio"],
      ["history", "Scrivi che ci troviamo sabato alle 10 in Piazza delle", "Scrivi che ci troviamo sabato alle 10 in Piazza delle Erbe"],
      ["phrase", "Il nostro punto di ritrovo sarà la fontana di", "Il nostro punto di ritrovo sarà la fontana di Madonna Verona"],
      ["assistant", "Ricorda che il percorso si conclude al Ponte di", "Ricorda che il percorso si conclude al Ponte di Castelvecchio"],
      ["task", "Conferma la visita al Museo degli", "Conferma la visita al Museo degli Affreschi"],
      ["child", "Se piove ci vediamo nella Biblioteca", "Se piove ci vediamo nella Biblioteca Civica"],
      ["insert", "Verifica la data del laboratrio.", "Verifica la data del laboratorio."],
      ["replace", "Cambia il luugo di ritrovo.", "Cambia il luogo di ritrovo."],
      ["delete", "Portate la macchinna fotografica.", "Portate la macchina fotografica."],
      ["multiple", "Sposta il laboratrio di fotografiia a saba", "Sposta il laboratorio di fotografia a sabato"],
      ["topic", "Please check the spelling of this senten", "Please check the spelling of this sentence"],
      ["complete", "Confermo la presenza di Ada.", "Confermo la presenza di Ada."],
    ],
  },
  editing: {
    messages: [
      { role: "user", content: "Il programma della conferenza prevede un corso di astronomia. La sede è il Palazzo delle Scienze. Per il volantino usiamo il titolo Una notte tra le stelle." },
      { role: "assistant", status: "complete", content: "Ho rivisto il programma della conferenza. Il corso di astronomia inizia alle 21." },
    ],
    tasks: [{ id: "task-photo", text: "Sistemare le fotografie del telescopio.", done: false }],
    // The fourth entry is the text already present to the right of the caret.
    cases: [
      ["middle", "🌠 Il corso di astron", "🌠 Il corso di astronomia inizia alle 21.", " inizia alle 21."],
      ["middle-name", "Inserisci il titolo Una notte tra", "Inserisci il titolo Una notte tra le stelle nel volantino.", " nel volantino."],
      ["left-and-right", "Rivedi il programa della confer", "Rivedi il programma della conferenza e le fotografie.", " e le fotografiie."],
      ["repeated", "Il telescoppio principale e il telescoppio di riserva.", "Il telescopio principale e il telescopio di riserva."],
      ["multiline", "Aggiorna il volantino.\nLa sede è il Palazzo delle", "Aggiorna il volantino.\nLa sede è il Palazzo delle Scienze"],
      ["no-rewrite", "Conserva il nome del file programma_v2.pdf.", "Conserva il nome del file programma_v2.pdf."],
    ],
  },
  handoff: {
    historyRecall: ["accent"],
    messages: [
      { role: "user", content: "Preparo un aggiornamento per il gruppo di revisione. Il rilascio è previsto per venerdì. Dobbiamo controllare il backup e provare l'esportazione sia su macOS sia su Linux. Ho allegato il verbale della riunione." },
      { role: "assistant", status: "complete", content: "Prima di procedere verifichiamo che il backup sia stato completato. Nel verbale sono elencate le modifiche richieste dal gruppo di revisione." },
    ],
    attachment: "Verbale di primavera.md",
    tasks: [],
    // Include ordinary sentence endings outside the previous exchange.
    cases: [
      ["agreement", "Esegui le prove sia su macOS sia", "Esegui le prove sia su macOS sia su Linux"],
      ["paraphrase", "Controlla che il backup sia stato", "Controlla che il backup sia stato completato"],
      ["attachment", "Il nome del file allegato è Verbale di", "Il nome del file allegato è Verbale di primavera.md"],
      ["common", "Fammi sapere se hai bisogno di ulteriori", "Fammi sapere se hai bisogno di ulteriori informazioni"],
      ["english", "Please let me know if you have any", "Please let me know if you have any questions"],
      ["accent", "Il rilascio è previsto per venerd", "Il rilascio è previsto per venerdì"],
      ["transpose", "Pubblica il verable della riunione.", "Pubblica il verbale della riunione."],
      ["several", "Conrtolla il backupp prima di proced", "Controlla il backup prima di procedere"],
      ["protected", "Mantieni il percorso /tmp/backupp/config.json.", "Mantieni il percorso /tmp/backupp/config.json."],
      ["complete", "Ti ringrazio per il controllo.", "Ti ringrazio per il controllo."],
    ],
  },
};

function distance(left, right) {
  const b = Array.from(right);
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (const ch of left) {
    const next = [row[0] + 1];
    for (let j = 0; j < b.length; j++)
      next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(ch !== b[j])));
    row = next;
  }
  return row[b.length];
}

function score(draft, expected, steps) {
  const distances = [draft, ...steps.map(step => step.value)].map(text => distance(text, expected));
  const before = distances[0], after = distances.at(-1);
  return { before, after, exact: after === 0, closer: after < before, worse: after > before,
    everyTabHelps: distances.slice(1).every((n, i) => n < distances[i]) };
}

function summarize(rows) {
  const changes = rows.filter(r => r.before > 0);
  const controls = rows.filter(r => !r.before);
  const sum = key => changes.reduce((n, r) => n + r[key], 0);
  const latencies = rows.map(r => r.visibleMs).filter(Number.isFinite).sort((a, b) => a - b);
  const middle = Math.floor(latencies.length / 2);
  const medianVisibleMs = !latencies.length ? null : latencies.length % 2 ? latencies[middle] :
    (latencies[middle - 1] + latencies[middle]) / 2;
  return { cases: rows.length, intendedChanges: changes.length, closer: sum("closer"),
    exactChanges: sum("exact"), unchangedControls: controls.filter(r => !r.steps.length).length,
    controls: controls.length, worse: rows.filter(r => r.worse).length, distanceBefore: sum("before"),
    distanceAfter: sum("after"), medianVisibleMs };
}

module.exports = { suites, score, summarize };
