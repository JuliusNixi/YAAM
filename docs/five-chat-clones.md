# Prove delle cinque chat — 5 ottobre 2026

Le richieste autorizzate in `@chickpea`, `@banana`, `@observatory`, `@church` e
`@root` sono state lette tramite l'MCP di gestione delle chat. Tutte chiedono
un unico subagente **Aspettatore e Salutatore**: scrivere la data corrente,
attendere personalmente 60 secondi, scrivere la data aggiornata e terminare;
il padre deve avviarlo, aspettarlo e confermare il risultato.

## Prove con i modelli remoti configurati

| Chat | Provider e modello | Effort | Attesa effettiva | Esito |
| --- | --- | --- | --- | --- |
| @chickpea | Antigravity / gemini-3.8-flash-high | high | 60,001560 s | Passata |
| @banana | Qwen / qwen3.8-max | default | 60,001074 s | Passata |
| @church | Qwen / deepseek-v4-pro | max | 60,002467 s | Passata |
| @root | Qwen / glm-5.2 | default | 60,001490 s | Passata |
| @observatory | Grok / grok-4.7 | medium | Nessuna esecuzione | Quota remota esaurita |

Ogni prova passata contiene un solo figlio nativo con il titolo richiesto.
Il suo transcript mostra la prima data come testo **prima** dell'attesa,
la ricevuta reale di `wait_seconds(60)` e la data aggiornata dopo. Le tre
chiamate temporali appartengono al figlio; il padre non ne esegue alcuna.
Il padre legge e verifica il risultato terminale, assegna il completamento
YAAM e restituisce la conferma. Nessuna prova crea una chat globale.

La prima prova Antigravity completava clock e attesa, ma scriveva le date
soltanto nel riepilogo finale. Non vale come prova della sequenza richiesta:
dopo aver precisato l'ordine nelle istruzioni, la ripetizione passa anche
questo controllo. Le prime prove Qwen terminate dal timeout del banco e
la prova precedente alla correzione dell'identità non sono conteggiate come
successi. `@church` ha anche creato un file nella cartella del proprio
figlio; il testo iniziale e finale richiesto rimane presente nella subchat.

Grok restituisce ancora **HTTP 429 `subscription:free-usage-exhausted`**:
620.166 token su 600.000, con disponibilità su finestra mobile di 24 ore.
La prova finale conferma lo stesso blocco. Non è stato cambiato modello,
effort o account. Questa quinta prova remota resta aperta: occorre attendere
il ripristino della quota o renderla disponibile dall'account.

## Correzioni applicate

- Il server MCP di isolamento espone clock e attesa in primo piano, senza
  richiedere comandi shell. Il tempo trascorso usa un clock monotono e una
  cancellazione non produce una ricevuta di successo. I tool restano
  autenticati anche nei figli, conservando il loro isolamento.
- Qwen riceve il catalogo MCP privato nella creazione della sessione ACP.
  Il primo spawn attende la verifica MCP del padre. Gli eventi ACP del
  figlio mantengono l'origine separata dal testo del padre. Una notifica
  di disponibilità arrivata per prima viene applicata soltanto dopo la
  registrazione dello spawn, così lo snapshot precede i suoi primi tool.
  L'identità proviene dall'intestazione nativa verificata, non dal modello.
- Antigravity riceve i nomi e i percorsi esatti degli schemi MCP pubblicati:
  non serve un comando `ls` soggetto a permessi per scoprirli. Le definizioni
  dei figli devono abilitare gli MCP e disabilitare ulteriori subagenti.
- Un incarico iniziale non può usare implicitamente le cartelle private del
  padre. Un file del padre può invece essere delegato esplicitamente,
  anche tramite la sua cartella output, senza concedere il transcript.
- L'ultimo output che richiede aiuto o dichiara l'incarico incompleto
  impedisce un falso completamento positivo. Il controllo copre MCP,
  stato, memoria, streaming, cronologia, interfaccia e archiviazione.
  Rimane possibile spiegare una conclusione verificata altrove.

## Ambiente e regressioni

Le cronologie lette via MCP sono esportate in fixture private. I cloni
usano directory, processi engine e sessioni native separati; viene
rieseguita la **prima richiesta originale** in una nuova sessione nativa,
con provider, modello, effort e modalità dei permessi originali. La
cronologia completa rimane nella fixture per la diagnosi: non viene
reinviata al modello, né vengono riattivati gli ID nativi storici.

Sono passate anche cinque prove con le CLI native e un modello locale
controllato, tutte con attesa realmente trascorsa di almeno 60 secondi.
Questa verifica copre il trasporto Grok, ma non sostituisce la sua prova
remota né dimostra il comportamento del modello remoto bloccato.

Passano **2.025 test Python su 2.030 raccolti**, **1.441 test Node**,
**10 scenari Electron delle sottochat** e **5 scenari Electron di
separazione dalle chat globali**, con **90 chiamate MCP reali**. Dopo
l'ultima precisazione delle istruzioni passano altri 45 test mirati.
Le cinque prove Python saltate richiedono AppKit, dipendenze audio o
Claude, assenti. Due moduli audio non pertinenti sono esclusi dal giro:
la raccolta completa iniziale confermava dipendenze `faster_whisper` e
`ctranslate2` mancanti. Non sono inclusi nei conteggi di test passati.

Ricevute, timestamp, identità, percorsi dei log, esclusioni e hash dei sorgenti (file locale `evidence/five-chat-timed-subagents.json`).

## Ripresa delle chat originali

L'istanza corrente e le conversazioni originali non sono state fermate,
riavviate o modificate. Le ricevute di fallimento storiche restano tali.
Occorre **riavviare YAAM** per caricare i sorgenti e il renderer aggiornati,
quindi riattivare le richieste nelle chat originali. Il padre deve prima
valutare gli incarichi storici pendenti; la prova in un nuovo clone non
autorizza a dichiarare riuscita l'esecuzione storica interrotta.

Non è ancora verificata la prosecuzione dentro queste cinque sessioni
originali. Rimangono aperti i task della prova remota Grok e della ripresa
delle chat originali dopo il riavvio: non è corretto affermare che tutte
e cinque siano già operative.
