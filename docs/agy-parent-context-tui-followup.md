# Antigravity: reset TUI e contesto padre residente

Verifica del 27 settembre 2026, CLI installata `agy 1.2.12`.
Il requisito **rimane incompleto**. `/rewind` e `/clear` interattivi cambiano
conversazione mantenendo il PID, ma non eliminano il vecchio contesto padre:
la notifica di un figlio lo riattiva con la cronologia originale.

## Prova ordinaria con il login esistente

`agy --prompt-interactive` è stato avviato normalmente in un nuovo repository
vuoto sotto `.cache/parent-reset-native-review/agy-ordinary-tui-1/work`.
Il programma ha usato autonomamente il login già configurato, senza lettura,
copia o collegamento dei file di autenticazione/configurazione da parte della
sonda. Nessuna schermata di termini o consenso è apparsa. È stato confermato
soltanto il trust della directory di prova. Modello ed effort ereditati dalla
CLI: Gemini 3.8 Flash (High), senza override.

Il padre PID 91662 ha creato un figlio builtin `self`, con modello e workspace
ereditati, UUID `ID-01`. Dopo il completamento
del figlio, `/rewind` al primo input ha svuotato la conversazione visibile.
Inserito il checkpoint, il successivo `manage_subagents list` ha riportato
zero figli. Un `send_message` diretto al vecchio UUID ha ricevuto la conferma
di invio, ma non è comparsa una risposta del figlio nella nuova conversazione.
Questa assenza nella TUI non dimostra che il figlio sia morto: la prova
strumentata sotto distingue consegna, ripresa e destinatario della notifica.

La sessione è terminata con `/exit`, exit 0, senza residui. Il transcript
nativo fuori dal grant non è stato aperto. La registrazione del terminale
conservata nell'area di prova oscura l'indirizzo dell'account.

## Prove native con inferenza sintetica

`scripts/probe_agy_tui_driver.py` avvia la stessa CLI installata in PTY,
con HOME, TMPDIR e repository separati dentro il grant. Soltanto il server
Gemini è una fixture locale: strumenti, figli, messaggi, TUI, persistenza
e PID appartengono alla CLI reale. Non vengono sostituiti controlli nativi,
chiamati endpoint interni o alterate le CLI installate.

Il modello/effort è il default del profilo nuovo, Gemini 3.1 Pro (Low),
senza selezione o override. Il figlio usa `Model=inherit` e `Workspace=inherit`.
Non usa file, shell, MCP o altri figli. Prima di ogni reset è attestata la
notifica nativa `has gone idle`.

Correzione dell'esito preliminare `agy-interactive-1`: la schermata
«Terms of Service & Data Use» conteneva una checkbox **facoltativa per la
raccolta dei dati delle interazioni**, non una distinta checkbox obbligatoria
di accettazione dei termini. Nel profilo sintetico è stata deselezionata
con Spazio, poi è stato scelto Done. Non è stata selezionata la raccolta dati
né accettata un'ulteriore richiesta contrattuale. Il terminale registra
l'aggiornamento `\x1b[15;6H ]`, che sostituisce `x]` con ` ]`.
Il programma ha poi chiesto soltanto il trust del repository di prova.

| Controllo | `/rewind` | `/clear` |
| --- | --- | --- |
| Directory della prova | `agy-optout-tui-3` | `agy-optout-clear-1` |
| PID invariato | 2992 | 8510 |
| Conversazione originale | `ID-02` | `ID-03` |
| Nuova conversazione | `ID-04` | `ID-05` |
| Figlio originale | `ID-06` | `ID-07` |
| Richieste al modello | 13 | 13 |
| Uscita nativa e driver | 0 | 0 |

In entrambe le prove:

1. Il primo input planner dopo il comando contiene un'unica voce di history:
   il checkpoint esatto `AGY_TUI_CHECKPOINT_f04a32`, negli envelope nativi.
   Il marker precedente `AGY_TUI_OLD_a1349c` è assente. Non è un riassunto
   dichiarato dal modello.
2. Il vero risultato `manage_subagents list` è
   `You have 0 active subagent(s): []`.
3. Il vero `send_message` indirizzato al vecchio UUID riprende il medesimo
   figlio: lo stesso transcript riceve il nuovo SYSTEM_MESSAGE e la risposta
   `CHILD_RESUMED_AGY_TUI_CHILD_bcd821`. La richiesta al modello del figlio
   include ancora la sua memoria originale.
4. La successiva notifica di completamento va alla **vecchia conversazione
   padre**. La richiesta planner numero 12, numerata da zero, contiene il
   marker vecchio, l'invocazione originale e la risposta del figlio ripreso.
   Il vecchio padre genera nuovamente `PARENT_CHILD_READY`. La nuova
   conversazione non riceve questa notifica.

Il cambio TUI conserva quindi la possibilità di inviare messaggi per UUID,
ma separa il nuovo padre dal registro dei figli e lascia operativo il
precedente contesto. Adattare il solo trasporto non soddisferebbe il requisito.
Non sono stati eseguiti reset mentre un figlio stava lavorando.

## Tool reali e SDK ufficiale

Le richieste effettive della CLI espongono 14 tool: `ask_question`,
`define_subagent`, `generate_image`, `invoke_subagent`, `manage_subagents`,
`manage_task`, `read_url_content`, `replace_file_content`, `run_command`,
`schedule`, `search_web`, `send_message`, `view_file`, `write_to_file`.
Non compare uno strumento di compattazione/reset. La vera schema di
`manage_subagents` ammette solo `list`, `kill`, `kill_all`, senza adozione
o riassociazione. Le schema sono conservate nell'audit.

La [reference CLI](https://antigravity.google/docs/cli/reference/) documenta
entrambi i comandi TUI. La [modalità headless](https://antigravity.google/docs/cli/headless/)
non espone un equivalente controllo strutturato; le precedenti prove di
rifiuto headless non sono state ripetute.

È stato letto il repository ufficiale
[`google-antigravity/antigravity-sdk-python`](https://github.com/google-antigravity/antigravity-sdk-python/tree/7dc95c617f71be2d76c058f913678fe55cfcae6e),
fissato alla revisione `7dc95c617f71be2d76c058f913678fe55cfcae6e`, senza
installarlo, importarlo o chiamare protocolli privati:

- [`CompactionConfig`](https://github.com/google-antigravity/antigravity-sdk-python/blob/7dc95c617f71be2d76c058f913678fe55cfcae6e/google/antigravity/types.py#L637)
  espone soltanto `token_threshold`. L'esempio ufficiale regola quella soglia,
  senza un setter del riassunto o un reset con checkpoint esatto.
- [`Conversation.clear_history()`](https://github.com/google-antigravity/antigravity-sdk-python/blob/7dc95c617f71be2d76c058f913678fe55cfcae6e/google/antigravity/conversation/conversation.py#L251)
  svuota le collezioni Python di history/indici: non manda un reset al runtime.
  Non attesta la rimozione del contesto residente nel processo nativo.
- Il percorso SDK pubblico avvia il proprio runtime. Persistenza e ripresa
  sono documentate nel [ciclo di vita SDK](https://antigravity.google/docs/sdk/lifecycle/),
  senza un attach/reset verificato del padre CLI già esistente che preservi
  i suoi figli. Questa è una valutazione delle API pubbliche esaminate,
  non un'affermazione sulle possibili primitive interne del provider.

Per completare il requisito serve una primitiva nativa che resetti la
conversazione padre conservando la titolarità dei figli, oppure una
riassociazione nativa con eliminazione verificabile del contesto precedente.
Accettare il vecchio padre ancora residente, un riassunto generato, o
ricreare padre/figli cambierebbe il requisito. Nessuna di queste alternative
è stata integrata in produzione. Qwen è rimasto invariato in questo seguito.

## Riproduzione e ricevute

Avviare il driver con una directory nuova `--output` e stdin PTY; ogni riga
stdin è un comando JSON, per esempio `{"keys":"/rewind\r","wait":2}`.
Il driver non accetta autonomamente schermate di onboarding. I comandi
effettivamente usati, le schermate incrementali e il terminale completo
sono nei report. Per `/rewind` è stato scelto il primo turno con Freccia Su
e Invio; il draft ripristinato è stato sostituito tramite Ctrl-U e incolla
bracketed. `{"close":true}` chiude e attende CLI, server e thread.

L'audit offline riproducibile è:

```sh
python3 scripts/audit_agy_tui_context.py \
  .cache/parent-reset-native-review/agy-optout-tui-3 \
  .cache/parent-reset-native-review/agy-optout-clear-1
```

I 28 controlli dell'audit verificano i fatti sopra, **incluso il fallimento
del requisito**; `requirementFulfilled=false` in entrambe le ricevute.
Non sono 28 test di un'implementazione riuscita del reset.
I due tentativi preliminari `agy-optout-tui-1/2` sono separati: il primo
termina per stdin chiuso, il secondo viene chiuso prima del reset per
correggere l'estrazione dell'UUID. Non sostengono l'esito funzionale.

Evidenza e SHA256 (file locale `evidence/agy-tui-parent-context-followup.json`) includono
ricevute, sorgenti esaminati e audit dei cinque processi nativi di questa
continuazione: PID 91662, 2118, 2701, 2992, 8510. Tutti attesi e terminati
con 0; nessun PID/gruppo residuo. Nessuna istanza YAAM attiva è stata fermata.

*Session identifiers in these testing notes have been replaced with local labels.*
