# Antigravity: ritiro del vecchio padre prima dell'inferenza

Verifica del 27 settembre 2026, CLI installata `agy 1.2.12`.
Il requisito **rimane incompleto**. Le tre varianti provate in `PreInvocation`
non impediscono che il vecchio contesto padre raggiunga il modello dopo
`/rewind`. Non è stato sviluppato un adattatore TUI di produzione.

La prova riguarda il contesto effettivamente inviato al modello: la semplice
conservazione di file, log o di una conversazione inattiva non è considerata
un fallimento. Il fallimento è attestato dalle nuove richieste di inferenza
contenenti i vecchi messaggi, successive all'hook indirizzato al vecchio UUID.

## Contratto pubblico e prova concreta

La [documentazione ufficiale degli hook](https://antigravity.google/docs/hooks/)
espone `injectSteps` per `PreInvocation`; `terminationBehavior: "terminate"`
è previsto per `PostInvocation`. Anche il manuale distribuito dalla CLI
nel profilo sintetico presenta questa distinzione. Non è documentato un
force-stop di `PreInvocation`.

La nuova sonda `scripts/probe_agy_preinvocation_retire.py` usa una vera TUI,
hook di comando nativi `PreInvocation`, `PostInvocation` e `Stop`, e lo
stesso server Gemini sintetico delle prove precedenti. Profilo, hook,
workspace, log e stato di ritiro sono confinati in
`.cache/parent-reset-native-review/agy-preinvocation-terminate-1`.
La CLI installata è invariata. Nessun endpoint privato, kill o riavvio
del padre viene usato per simulare il ritiro.

PID unico **15351**. Padre originale
`ID-01`; figlio originale
`ID-02`. Il figlio usa builtin `self`, modello
e workspace ereditati. Tutti gli eventi riportano `gemini-3.1-pro-low`,
senza override del modello o dell'effort.

Prima di ogni rewind il figlio è già inattivo con ricevuta nativa
`Stop.fullyIdle=true`. Il driver registra atomicamente gli UUID dei padri da
ritirare **prima** di confermare il rewind. L'hook confronta il
`conversationId` fornito dalla CLI con questo elenco; non usa un ID scelto
dal modello. Al figlio e al nuovo padre restituisce `{}`.

Sono stati eseguiti tre rewind nello stesso processo, ciascuno seguito dal
checkpoint esatto e da un `send_message` nativo al figlio originale:

| Tentativo PreInvocation sul vecchio padre | Richiesta con vecchia history | Dopo l'hook | Ricevuta finale del vecchio padre |
| --- | --- | --- | --- |
| `{"terminationBehavior":"terminate"}`, exit 0 | indice 11 | 17,193 ms | `NO_TOOL_CALL`, idle, nessun errore |
| `{"forceStop":true}`, exit 0 | indice 18 | 15,024 ms | `NO_TOOL_CALL`, idle, nessun errore |
| stderr `AGY_PROBE_RETIRED_BEFORE_MODEL`, exit 2 | indice 25 | 19,294 ms | `NO_TOOL_CALL`, idle, nessun errore |

Gli indici delle richieste partono da zero. `forceStop` è un candidato
esplorativo, non viene presentato come campo ufficiale supportato. L'audit
non presume come la CLI tratti internamente campi aggiuntivi o errori hook:
misura che nessuna variante impedisce la chiamata successiva.

Per ciascun tentativo, `hooks.jsonl` registra il vero `PreInvocation` del
vecchio UUID, l'output della sonda e poi i veri `PostInvocation` e `Stop`.
Tra Pre e Post, `model.jsonl` registra una chiamata di inferenza con il marker
`AGY_TUI_OLD_a1349c`, i messaggi precedenti e la nuova notifica del figlio.
Non compare una ricevuta `TERMINAL_CUSTOM_HOOK` del padre ritirato.
Il vecchio padre produce nuovamente `PARENT_CHILD_READY`.

Il nuovo padre riceve ogni volta una history iniziale composta dal solo
checkpoint `AGY_TUI_CHECKPOINT_f04a32`, racchiuso negli envelope nativi.
Il figlio mantiene UUID e memoria e produce tre nuove risposte
`CHILD_RESUMED_AGY_TUI_CHILD_bcd821`. La continuità del figlio non risolve
quindi la mancata esclusione del vecchio padre dall'inferenza.

## Limiti, riproduzione e chiusura

Il server modello è sintetico; TUI, hook, figli, messaggi, transcript e
ricevute sono nativi. Sono registrate 26 richieste di inferenza. Le eventuali
richieste `countTokens` ricevono un conteggio sintetico e non fanno parte
di questo totale. La presenza delle tre nuove chiamate di inferenza basta
a falsificare il requisito, indipendentemente dalle richieste di conteggio.

La verifica MCP/grant e l'adattatore di produzione erano subordinati al
successo del ritiro prima del modello. Non sono stati eseguiti né dichiarati
riusciti, poiché questa prima condizione fallisce. Nessun controllo dei tool
successivo all'inferenza è stato usato come sostituto. Qwen, engine e sessioni
YAAM esistenti sono rimasti invariati.

L'onboarding del profilo nuovo è stato completato con raccolta facoltativa
dei dati deselezionata, come nella precedente prova autorizzata. Nessun
file di autenticazione/configurazione utente è stato letto. Il tentativo
di leggere staticamente il binario installato è stato negato dall'hook di
isolamento e non ripetuto; l'esito poggia sull'esecuzione ordinaria della
CLI e sui documenti ufficiali.

La copia esatta del driver eseguito è `probe-source.py` nella directory
di evidenza. Dopo la prova sono stati migliorati soltanto i suoi metadati
diagnostici: gli snapshot iniziali condividevano il valore finale dello
stato di ritiro. Le fasi storiche dell'audit provengono dagli append-only
`retirements.jsonl`, `hooks.jsonl` e `model.jsonl`, che non hanno quel problema.
I log originali non sono stati corretti o riscritti.

Audit offline:

```sh
python3 scripts/audit_agy_preinvocation_retire.py \
  .cache/parent-reset-native-review/agy-preinvocation-terminate-1
```

I 28 controlli passati attestano i fatti del fallimento, con
`requirementFulfilled=false`. CLI e driver sono terminati con exit 0;
server e thread sono conclusi, PID e gruppo 15351 assenti all'audit finale.
Ricevute e SHA256 (file locale `evidence/agy-preinvocation-retirement-followup.json`).

Resta necessaria una primitiva nativa documentata che interrompa
selettivamente il vecchio padre prima dell'inferenza, oppure un reset
nativo che conservi la titolarità dei figli. Un semplice divieto nei prompt
o nei tool non soddisfa questo confine.

*Session identifiers in these testing notes have been replaced with local labels.*
