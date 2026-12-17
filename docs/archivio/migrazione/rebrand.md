# Passaggio a YAAM

YAAM significa **Yet Another Agent Manager**.

La migrazione deve essere eseguita con l’app chiusa: l’istanza aperta usa gli
stessi sorgenti, interpreti, strumenti MCP e dati che devono cambiare nome.
Il programma rifiuta l’applicazione se trova l’app, motori o altri processi
ancora attivi nella cartella dell’installazione e ne mostra PID ed eseguibile.
Il launcher arresta automaticamente il solo servizio notifiche residuo di
questa installazione, dopo che tutti gli altri processi sono usciti. Verifica
il percorso esatto dell’eseguibile, invia SIGTERM e attende al massimo cinque
secondi; se non termina, la migrazione si ferma prima del backup. Non usa SIGKILL.
L’invocazione diretta di `rebrand.py --apply` richiede l’opzione
`--stop-notification-helper` per questo comportamento; `--check` non arresta nulla.

## Applicazione

1. Chiudere completamente l’app con **Cmd+Q** e le eventuali altre istanze.
2. Aprire `Passa a YAAM.command` nella cartella dell’installazione.
3. Attendere il messaggio di completamento, quindi avviare l’app dalla cartella
   rinominata `YAAM` con il comando abituale (`npm start`).

Il launcher include l’installazione, i progetti e le chat contenuti al suo
interno, la cartella delle preferenze personali e il profilo Electron nella
home. Il backup viene conservato nella cartella sorella
`agent-manager-migration-backups/<data-ora>`; non viene cancellato.

Per la sola ispezione, senza modifiche:

```sh
python3 scripts/rebrand.py --check
```

Il programma aggiorna testo, chiavi JSON, messaggi, percorsi, nomi di file e
cartelle, riferimenti negli archivi ZIP e collegamenti simbolici. Non segue i
link verso altri dati. I collegamenti assoluti interni diventano relativi,
così restano validi dopo lo spostamento dell’installazione. Le cache Python e
Chromium e i metadati Finder vengono rigenerati quando servono.

I digest delle citazioni valide vengono aggiornati sul medesimo intervallo
UTF-16 del messaggio trasformato, anche quando la selezione taglia il nome a
metà. Una citazione già non disponibile rimane non disponibile.

SQLite viene aggiornato attraverso SQL, con checkpoint WAL, ricostruzione
degli indici FTS, compattazione e controllo di integrità. I componenti macOS
modificati vengono firmati nuovamente. Gli archivi di vecchi test che avevano
già firme non valide sono segnalati separatamente.

Le sequenze casuali nelle immagini compresse, nei dati multimediali base64,
nei contenuti cifrati e nelle mappature VLQ delle source map vengono preservate:
non sono il nome dell’app. I contenuti testuali e i riferimenti leggibili
vengono invece verificati dopo la conversione.

## Errori e ripristino

Le collisioni tra nomi esistenti e nuovi nomi bloccano la migrazione. Un formato
binario non supportato che contiene il vecchio nome provoca un errore esplicito.
Se conversione, firma o verifica falliscono, il programma ripristina le
cartelle originali dal backup e conserva anche le copie non riuscite.

`report.json` nel backup indica `complete`, le cartelle migrate, gli eventuali
errori e i ripristini effettuati. Se anche il ripristino incontra un errore,
gli originali rimangono nelle sottocartelle numerate del backup.

## Verifiche effettuate prima dell’applicazione

- 25 test specifici della migrazione: formati, collisioni, link, indici FTS,
  citazioni, contenuti cifrati, rifiuto dell’istanza attiva e ripristino.
  Comprendono dieci regressioni sulla gestione dei processi: riconoscimento
  esatto del servizio notifiche, arresto osservato, mancata uscita, PID
  riutilizzato, errori di arresto, modalità di sola lettura e riapertura
  dell’app. Una prova macOS esegue una migrazione completa di dati sintetici
  dopo aver arrestato un processo nativo di prova nella cartella isolata.
- Copia isolata del progetto reale: 102 chat e 903 messaggi confrontati per
  intero con la trasformazione attesa. Nessuna differenza aggiuntiva. La chat
  della migrazione è verificabile definitivamente solo dopo la sua chiusura.
- 16 riferimenti a citazioni ancora risolvibili dopo la migrazione; 4 digest
  aggiornati per il nuovo testo, conservando gli intervalli originali.
- Suite JavaScript: 1.544 test; 1.536 passati, 8 fallimenti riprodotti anche
  sul codice originale in copie isolate.
- Suite Python: 2.164 test in 172 moduli, con un test online saltato. Due prove
  inizialmente non riuscite passano ripetendole con l’ambiente corretto.
- Istanze Electron isolate per avvio, impostazioni, riavvio, cartelle della
  cronologia, notifiche, chiamate MCP reali e dieci formati di anteprime;
  nessuna richiesta ai provider reali. La prova delle anteprime usa Python
  dell’ambiente dedicato ai test, che contiene PyMuPDF.

Questi risultati riguardano la copia di prova preparata prima dell’applicazione.

## Verifica dopo l’applicazione — 14 novembre 2026

Il launcher è stato eseguito dall’utente e l’installazione riaperta dalla
cartella `YAAM`. La verifica successiva ha confermato:

- Nessun vecchio nome nei nomi di file, cartelle e collegamenti dell’installazione;
  nessun residuo testuale nella scansione dell’installazione, delle preferenze
  personali e del profilo Electron. La nuova cartella di verifica è esclusa
  dalla scansione perché i test vi generano appositamente dati con il vecchio nome.
- 104 chat e 911 messaggi leggibili al momento del controllo, senza errori
  strutturali; tutti i 16 descrittori di citazione ancora validi.
- Le corrispondenze binarie residue sono contenuti opachi preservati. I 13
  database che contengono tali sequenze superano il controllo di integrità
  e non conservano vecchi riferimenti nei campi testuali da migrare.
- Preferenze valide, progetto recente esistente nel nuovo percorso e nomi
  coerenti in `package.json` e nel lockfile. Firme dell’app Electron e del
  servizio notifiche valide, entrambi con nome visualizzato `YAAM`.
- 25 test della migrazione superati su una nuova copia isolata dei sorgenti.
- 85 test JavaScript pertinenti: 82 superati e 3 fallimenti già presenti
  nei risultati del codice precedente, senza nuovi test falliti.
- Avvio, preferenze, caricamento e modifica della cronologia, trasferimento
  del progetto e riavvio verificati in istanze Electron con progetti e
  profili separati: entrambe le suite concluse con esito positivo.

La verifica non ha richiesto modifiche ai dati dell’istanza attiva né una
nuova esecuzione della migrazione. Il report del backup esterno non è stato
riletto in questa fase; i controlli descritti riguardano lo stato effettivo
dell’installazione migrata.
