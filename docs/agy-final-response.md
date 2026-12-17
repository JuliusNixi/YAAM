# Risposte finali AgY: troncamento del renderer e chiusure senza risposta

Verifica del 15 novembre 2026.

## Causa riprodotta

Nella chat autorizzata @comet le risposte finali dei messaggi 1 e 9 (indici da
zero) erano già salvate. Gli output degli strumenti contenevano rispettivamente
14 e 1368 caratteri NUL, provenienti dai flussi dei PDF.

Il parser Python conservava il testo completo, ma il renderer QuickJS richiamava
Python passando una stringa attraverso un confine C terminato da NUL. Al primo
NUL il callback riceveva solo il prefisso. Il testo finale non entrava nell'HTML:
non era un problema di mancata generazione della risposta in quei due turni.
Il messaggio 5, invece, non conteneva una risposta finale salvata.

Il callback del parser ora riceve il testo serializzato in JSON. Nessun carattere
viene eliminato dalla conversazione; restano validi gli offset delle citazioni.
Sui due messaggi originali il renderer corretto produce rispettivamente 5817 e
5695 caratteri di testo fuori dalle sezioni richiudibili di attività, inclusi i
riepiloghi finali. I test permanenti usano esclusivamente dati sintetici.

## Chiusure native senza risposta

L'MCP YAAM_task_chat_sys richiede esplicitamente una risposta conclusiva e la
ricorda nel risultato dell'ultimo completamento senza lavoro azionabile.

Nelle sessioni live AgY un SUCCESS senza testo del modello dopo gli ultimi
strumenti avvia un seguito automatico nella stessa conversazione e richiesta.
Le continuazioni per i task aperti hanno precedenza. Anteprime, ragionamento e
testo precedente agli strumenti non bastano. Stop, errori, nuovi messaggi,
manutenzione del contesto e deleghe pendenti non vengono scavalcati.

Sono ammessi al massimo due tentativi per messaggio utente; dopo si restituisce
un errore visibile e localizzato, conservando l'attività svolta. Non si dichiara
completato lavoro non verificato. Non sono introdotte nuove dipendenze.

## Verifica e isolamento

Tutte le esecuzioni sono avvenute in una copia separata di codice e test, con
progetti, profili e directory temporanee dedicati. Nessun riavvio o test
sull'applicazione in uso.

- Regressioni Python: gruppi di 104, 79 e 78 test superati (alcuni ripetuti).
- Regressioni Node: 129 test, più 6 sul trasporto del renderer e la cache.
- Riproduzione NUL: fallisce prima della patch e passa dopo, anche attraverso
  il trasporto Node/Python reale, con CRLF, Unicode e offset UTF-16.
- Audit traduzioni: nessun errore.
- CLI AgY installata, TUI, MCP e motore reali, con modello simulato su loopback:
  recupero positivo e silenzio persistente verificati. Un hook pubblico di
  prova termina il turno dopo gli strumenti, senza sostituire il risultato
  nativo. PID, conversazione e request ID restano invariati; un solo risultato
  arriva all'host. Nel negativo il recupero termina dopo due tentativi, con
  codice di errore; processi e lettori terminano regolarmente.

Riprodurre le prove native in un progetto isolato:

```sh
python scripts/probe_antigravity_final_response.py --output /percorso/isolato/positivo
python scripts/probe_antigravity_final_response.py --never-answer --output /percorso/isolato/negativo
```

Il test non misura la capacità di un modello remoto di seguire le istruzioni.
Le sessioni già avviate mantengono i moduli caricati: riavviare YAAM per caricare
anche il renderer corretto. La cache persistente viene invalidata dal fingerprint
dei sorgenti del renderer, senza modificare o cancellare le chat.
