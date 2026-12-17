# Claude: revisione del checkpoint e verifica dell'engine completo

27 settembre 2026. **Due checkpoint consecutivi funzionano sullo stesso
processo Claude, con un figlio nativo conservato e riattivato dopo entrambi.**
La prova finale attraversa `engine.chat.main`, `ChatInteractions`,
`LiveChatSession`, l'adattatore Claude, i controller, gli hook e i bridge MCP
del prodotto. Non usa uno stub di owner o sessione.

La CLI installata è Claude Code `2.1.283`. Il trasporto del modello punta a un
endpoint HTTP locale con risposte programmate: prova il protocollo reale e
i messaggi effettivamente inviati, non le capacità di ragionamento di un
modello a pagamento. Tutte le home e la conversazione del test sono nuove;
nessuna credenziale, cronologia utente o istanza YAAM aperta viene usata.

## Correzioni effettuate

- `engine/claude_context_control.py`: il risultato di `/clear` e quello del
  checkpoint devono riportare l'UUID dell'input inviato dal controller,
  tramite `user_message_uuid` o `user_message_uuids`. L'ID della sessione da
  solo non basta a distinguere i turni automatici o risultati tardivi.
  `is_error` deve essere esplicitamente `False` per confermare il successo.
- Gli eventi Claude dei figli `system.task_*` sono top-level anche senza
  `parent_tool_use_id`. Ora passano al parser ordinario durante il checkpoint,
  invece di essere nascosti insieme agli eventi interni del padre.
- `engine/permission_clis.py`: le notifiche dei figli non aggiornano più
  `claude_session_id`. Una notifica tardiva può ancora riportare la sessione
  precedente a `/clear`; usarla come identità corrente avrebbe inviato il
  seguito al vecchio ID. Il controller consuma gli eventi del checkpoint
  prima dell'aggiornamento dei metadata ordinari.
- Un replay duplicato dell'input non invia più un secondo interrupt. Le
  risposte a richieste native rispettano il relativo schema: tool negato,
  elicitation declinata, controllo sconosciuto rifiutato.
- `engine/native_context_control.py`: per Codex, `canAcceptDirectInput is
  False` produce immediatamente `ok=False, contextChanged=False`, prima di
  richiedere i turni o tentare un revert. `None` resta capacità sconosciuta.

Non sono stati modificati `native_mcp_routing.py` o `subagent_scope.py`.
Le aggiunte Grok svolte in parallelo dal padre non appartengono a questa
revisione; le modifiche qui apportate al controller comune sono limitate
al controllo di capacità Codex.

## Prova finale attraverso l'engine

Comando riproducibile, con directory di output nuova:

```sh
python3 scripts/probe_claude_context_engine.py --tool-race \
  --output .cache/claude-context-engine-new
```

Il processo figlio del probe esegue il vero entry point della chat. La sola
strumentazione del trasporto registra richieste/eventi e, con `--tool-race`,
ritarda di 0,7 secondi il primo interrupt per consentire al modello fittizio
di tentare una chiamata `Write` mentre il blocco è attivo. Le risposte della
CLI, gli hook e le ricevute del controller non sono sostituiti o simulati.
Il limite complessivo è 90 secondi; il cleanup conserva separatamente i PID
dell'engine e della CLI e chiude anche i gruppi nativi in caso di errore.

Run finale: `.cache/claude-context-full-followup-verified`.

| Identità | Valore |
| --- | --- |
| PID engine | `54593` |
| Unico PID Claude | `54594` |
| Sessione iniziale padre | `ID-01` |
| Dopo checkpoint 1 | `ID-02` |
| Dopo checkpoint 2 | `ID-03` |
| Unico figlio nativo | `a2e184898e8e1caad` |
| Chiamate modello del figlio | 3: prima assegnazione e due riprese |
| Uscita engine / CLI | `0` / `0` |

La selezione nativa predefinita resta invariata: tutte le richieste modello
osservate usano `claude-opus-5-5` ed effort `medium`. Il test non imposta un
override di modello/effort sul figlio.

Verifiche sui log reali:

1. Due `conversation_reset`, due risultati nativi `/clear`, due replay
   dell'esatto input checkpoint e due risultati terminali attribuiti ai
   rispettivi UUID. Entrambi i checkpoint vengono confermati.
2. Dopo il primo clear nessuna richiesta modello del padre contiene `OLD`;
   dopo il secondo nessuna contiene `OLD` o `SUMMARY1`. `SUMMARY2` compare
   nelle richieste successive al secondo checkpoint.
3. Ogni transazione resta bloccata fino al commit host. Il seguito accodato
   non riceve `followup_ack` prima del rilascio. Una seconda operazione
   concorrente viene rifiutata senza rimuovere il blocco originale.
4. Nel run finale il secondo checkpoint incontra anche una risposta automatica
   del padre ancora in corso. Il controller rifiuta senza mutazioni; il probe
   aspetta il risultato e ripete, con limite di cinque tentativi. Nessun
   risultato busy viene trattato come un successo.
5. Lo stesso `task_id` del figlio compare in tre `task_started`, i successivi
   due marcati `(resumed)`. Le richieste delle riprese conservano i precedenti
   output `CHILD_ACK_1` e poi `CHILD_ACK_2`. Il record YAAM mantiene l'incarico
   originale `CHILD_…` e lo stesso ID host, aggiungendo solo gli alias dei
   nuovi tool call. Lo stato terminale finale è `nativeStatus=completed`
   (`waiting` nel flusso host, che richiede verifica esplicita del padre).
6. Il modello fittizio emette davvero `Write`: l'hook reale risponde
   `Native context checkpoints cannot use tools.` Il file non esiste dopo
   la prova e la chiamata interna non viene mostrata nella conversazione
   utente. L'interrupt termina il turno sul processo originale.
7. Dopo la chiusura, entrambi i PID e i rispettivi gruppi risultano assenti.
   Nessun arresto forzato è stato necessario nella prova finale.

`report.json`, `host-requests.json`, `host-events.jsonl`,
`native-requests.jsonl`, `native-events.jsonl`, `native-pids.jsonl`,
`native-exits.jsonl` e `model-requests.jsonl` restano nella directory del run.
La sintesi verificata è in
`evidence/claude-context-followup.json` (locale).

## Test e limiti

Lo smoke richiesto è stato eseguito prima e dopo le correzioni:

```sh
python3 scripts/probe_claude_clear.py --with-child --controller \
  --output .cache/claude-clear-followup-final
```

L'ultima esecuzione usa PID `54046`, termina con codice zero e supera tutti
gli undici controlli, compresi il reset, la rimozione della vecchia sentinella
e la ripresa del figlio.

Sono passati **92 test**:

```sh
python3 -m unittest tests.test_native_context_control \
  tests.test_claude_context_control tests.test_claude_context_integration \
  tests.test_live_provider tests.test_claude_subagent_lifecycle \
  tests.test_native_subagent_controls
```

Le regressioni coprono UUID estranei o assenti, input echo errato o duplicato,
risultato senza successo esplicito, interrupt rifiutato, timeout, errore dopo
il reset, commit host fallito, operazione concorrente, lifecycle dei figli e
guard Codex. Una prova stdio con il vero `LiveChatSession` inserisce una
notifica tardiva con il vecchio session ID e verifica che il seguito usi
l'identità corrente sul medesimo processo.

Le prime iterazioni del nuovo harness sono conservate: una ha inviato il
checkpoint mentre il figlio era ancora attivo, un'altra mentre il padre
gestiva una notifica automatica; entrambe hanno dimostrato il rifiuto previsto.
Un'iterazione classificava la ripresa del figlio come richiesta del padre;
è stato corretto il classificatore del test, non il provider. I run
`claude-context-full-followup-4`, `-final` e `-verified` hanno completato tutti
i controlli attivi nelle rispettive versioni del probe.

La conservazione verificata del figlio riguarda identità, record host e
precedenti output nella richiesta modello. Non viene dedotta l'uguaglianza
byte per byte dell'intero contesto interno del servizio: nella ripresa la
CLI non ripete il testo originale dell'incarico nella richiesta modello,
mentre il record YAAM lo conserva. Il reset nativo del contesto di un figlio
Claude non è stato abilitato: questo percorso sostituisce solo il padre.
Versioni CLI che non attribuiscono i risultati agli UUID inviati non possono
ricevere un falso `contextReplaced`: il blocco resta attivo e l'operazione
richiede recupero o arresto della sessione.

*Session identifiers in these testing notes have been replaced with local labels.*
