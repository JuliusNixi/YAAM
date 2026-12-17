# Revisione dell’integrazione del padre Antigravity

Stato: integrazione in corso, 28 settembre 2026. Questo documento distingue
le verifiche concluse dai controlli che devono ancora passare nell’engine.
Le 70 verifiche della sonda TUI dimostrano la fattibilità del trasferimento
della cronologia; non sostituiscono i test dell’adattatore di produzione.

| Controllo | Evidenza / stato |
| --- | --- |
| CSI malformati, numeri eccessivi, OSC/DCS incompleti | Corretto; 14 test locali del parser e del reader, incluse PTY reali locali. |
| EOF ed errori del reader propagati senza attendere indefinitamente | Corretto negli stessi 14 test; cancellazione prioritaria. |
| Conferma del checkpoint | Richiedere `PreInvocation` attestato con token, ID padre diverso, primo input esatto e successivo terminale correlato. La vecchia accettazione del solo testo in uno `Stop` è stata riprodotta e segnalata. |
| Stop tardivo di un figlio durante il checkpoint padre | Deve restare nel suo ambito e non far fallire o confermare il checkpoint del padre. |
| Conferme dei permessi | Correlare chiamante, tool pendente e conferma corrente; ricontrollare dopo la risposta dell’utente. Testare anche i dinieghi e la precedenza dei hook obbligatori. |
| Errori nella lettura del transcript | Distinguere l’assenza iniziale ammessa dagli errori successivi; non sostituire silenziosamente la cronologia valida con un array vuoto. |
| Stato logico dei figli | Dopo il ricambio conservare stato e risoluzione; un eventuale `native_terminated` della vecchia esecuzione non deve impedire il controllo della nuova. |
| Recupero dopo errore | Gli smoke engine 16/18/19/20 confermano retry dopo kill, checkpoint, errore di commit e abort; il 21 conferma arresto e riapertura con nuovi figli. Restano da verificare il commit del documento host prima del rilascio e l'esclusione del vecchio prompt ricostruito dalla UI. |
| Risposta a release/abort | Rispondere al `controlId` dell’operazione corrente; conservare il token originale come identità della transazione. |
| Retry del provider | Corretto: 10 test Node distinguono il trasporto iniziale e di ripresa, argv, modello/effort e callback. I tre fallimenti del vecchio `resend` sono stati rilevati prima della correzione; i peer sono sintetici. |
| Sistemi non POSIX | Gli import Unix sono ora interni al trasporto POSIX; gli altri sistemi conservano il trasporto JSON. |
| Copie integrali e archivio | La pulizia selettiva del journal dopo svuotamento dell’archivio passa 92 Python, 83 Node e 7 Electron; hash ricontrollati e processo concluso. Restano da verificare le nuove copie AGY: private nella sottochat o rimosse dopo commit, conservate durante recovery. |

I limiti di importazione devono essere espliciti. Il percorso supportato
non deve essere disabilitato soltanto perché non esiste una stima nativa
prospettica della capacità per qualunque cronologia. Occorrono invece copie
integrali persistite prima della mutazione, ricevute native dopo il ricambio
e recupero se l’operazione fallisce. Media, risorse esterne o dati non
rappresentabili devono produrre un errore esplicito prima del ritiro.

Le fixture Node `new-provider-stack.test.js` e
`antigravity-retry-stack.test.js` ora distinguono TUI e JSON e passano tutti
i 10 casi, senza salti. Un peer simulato JSON non attesta la correttezza
della PTY reale, verificata separatamente dagli smoke nativi.

La ripresa del figlio nei nuovi smoke non viene dedotta dalla risposta del
padre: ogni ciclo conserva una ricevuta terminale del nuovo figlio e una
redemption MCP con il nuovo ID del padre. Il caso 19/20 verifica inoltre
che il record logico non mantenga `native_terminated` dopo il ricambio.
I risultati intermedi sono in `.cache/parent-reset-native-review/`; il
rapporto finale dovrà indicare i sorgenti effettivamente usati.

Controlli ancora in corso: approvazioni e dinieghi dei normali tool sul
trasporto TUI, compattazione del solo figlio AGY live/offline sul nuovo
trasporto, cancellazione delle copie native dopo svuotamento dell’archivio.

L'accesso residuo ai transcript archiviati nei runtime del padre è stato
riprodotto e corretto. Il rapporto
`.cache/native-archive-access-final/report.json` conserva il caso precedente
che esponeva la sentinella e le verifiche successive: 119 regressioni Python,
7 test finali Python e 7 Node. Il padre ha ricontrollato gli otto hash e
l’assenza dei 19 PID. Le ricerche e copie ricorsive non possono includere
gli storici revocati; i file del fratello e gli output ordinari restano
accessibili. La revoca di lettura non equivale alla rimozione fisica dei
log ancora di proprietà della CLI: questo secondo passaggio resta in corso.

La regressione separata del solo figlio AGY ha trovato tre problemi nel
trasporto nuovo: una lettura durante il checkpoint, uno snapshot orfano
creato prima dell'evento di spawn e output duplicato. Il collector precedente
considerava sufficiente un solo diniego; ora controlla ciascun checkpoint.
Il rapporto negativo è `.cache/agy-child-tui-verificabile-audit.json`.
Per la barriera il padre ha riprodotto deterministicamente il binding del
candidato tra la prima verifica e la risoluzione dello scope: cinque hook
e il router MCP lasciavano passare la chiamata. Il ricontrollo sullo scope
risolto chiude il caso; 88 test mirati passano senza impedire l'accesso del
fratello già esistente o della generazione attiva. La ripetizione nativa e
gli altri due fix restano in corso. Ricevute:
race dello scope (file locale `evidence/native-checkpoint-scope-race.json`).

## Esito della ripetizione TUI dei figli

Il padre ha verificato `.cache/agy-child-tui-fixed-verificabile-audit.json`: 60 test, 21 controlli live e22 offline, quattro checkpoint distinti negati. Nessuna sottochat orfana, risposta duplicata o modifica dello snapshot originale. Otto PID assenti. Quattordici dei quindici hash coincidono alla rilettura; il solo journal delle generazioni è stato modificato dopo le sonde per il recupero del padre. Nessuna sostituzione dei risultati intermedi con il conteggio della suite completa.
