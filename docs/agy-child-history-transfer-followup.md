# Antigravity: kill, rewind e trasferimento integrale del figlio

Verifica del 27 settembre 2026, CLI installata `agy 1.2.12`.
La pista conserva la history conversazionale tramite `/fork`, ma
**non soddisfa il requisito completo**: la copia diventa una conversazione
autonoma, perde il ruolo di sistema da subagente e non ha più un parent ID
nella metadata MCP. Il problema non è il cambio di UUID, che era consentito.

## Sequenza realmente eseguita

Sonda `scripts/probe_agy_child_history_transfer.py`, directory
`.cache/parent-reset-native-review/agy-child-history-transfer-1`.
Un unico processo TUI, PID **23418**, e un unico server MCP di prova,
PID **23420**. Modello ed effort rimangono `gemini-3.1-pro-low` in tutti
gli eventi; nessun override. Profilo, repository, hook e ricevute sono isolati
dentro il progetto autorizzato. Il modello è una fixture Gemini locale;
TUI, figli, strumenti, MCP, persistenza e hook sono nativi.

1. Il padre `ID-01` crea il figlio builtin
   `self` `ID-02`, con modello e workspace
   ereditati. Il figlio chiama il vero MCP `historyprobe/receipt`, approvato
   una sola volta dalla TUI. Il risultato include
   `UNSUMMARIZED_TOOL_DETAIL_f372ae: 719-Cobalt-42`; la risposta finale del
   figlio è soltanto `CHILD_READY`, senza quel dettaglio.
2. Ricevuto `Stop.fullyIdle=true` del figlio, vengono conservati transcript
   integrale nativo e richiesta modello osservata. Il padre esegue il vero
   `manage_subagents kill` sul vecchio UUID. La ricevuta conferma un figlio
   ucciso; il padre termina il turno con `fullyIdle=true`. Il vecchio
   transcript resta identico, conservato dal provider.
3. `/rewind` al primo turno mantiene il PID e crea il nuovo padre
   `ID-03`. La prima richiesta planner contiene
   una sola voce di history con il checkpoint esatto
   `AGY_TUI_CHECKPOINT_f04a32`, negli envelope nativi.
4. `/resume <vecchio-UUID-figlio>` apre nella stessa TUI la conversazione
   già uccisa. `/fork` la copia nel nuovo UUID
   `ID-04`, senza un altro processo CLI.
5. Un input innocuo alla copia provoca una nuova chiamata al medesimo MCP,
   nuovamente approvata una sola volta. Si confrontano la richiesta modello,
   la metadata autentica MCP e il contesto di sistema della copia con quelli
   del figlio originale.

`/resume` con UUID è determinante: il selettore interattivo non elencava il
figlio e la ricerca del suo ID non trovava corrispondenze, mentre il comando
con argomento lo apre realmente. `/fork` funziona anche dopo il kill.

## Cosa viene preservato e cosa cambia

La prima richiesta modello della copia, indice 12 da zero, contiene come
prefisso **tutta** la history precedente del figlio: messaggio iniziale,
chiamata MCP, risultato e risposta finale. Il confronto strutturale è esatto,
inclusi ruoli, argomenti e ID della chiamata/risposta tool. Il dettaglio
non presente nella risposta finale è ancora nell'input modello. Non è stato
incollato un transcript nel prompt né prodotto un riassunto.

Rimangono identici anche `tools` e `generationConfig`. Il server MCP è lo
stesso processo. Nelle richieste successive al checkpoint non compare il
marker del vecchio padre e gli hook non registrano sue nuove invocazioni.
Questa assenza vale per la finestra della prova, non dimostra ogni possibile
evento asincrono futuro.

La copia, però, cambia il contesto di sistema effettivo:

- Scompare l'intera sezione nativa `<subagent_reminder>`, che identificava
  il chiamante e stabiliva come riportargli i risultati. Cambiano inoltre
  UUID e directory degli artefatti, variazioni attese per una nuova generazione.
- La chiamata MCP originale contiene `conversation_id` del figlio e
  `parent_conversation_id` del vecchio padre. La chiamata della copia contiene
  il nuovo `conversation_id` e **nessun** `parent_conversation_id`.
- Tornando al nuovo padre, `/agents` mostra soltanto l'agente default,
  senza la copia tra i subagenti. Non viene dichiarata una nuova ricevuta
  riuscita di `manage_subagents list` dopo il fork: quel tentativo distinto
  fallisce come descritto sotto.

Le schema realmente inviate al modello non offrono il raccordo mancante.
`invoke_subagent.Subagents[]` ammette solo `TypeName`, `Role`, `Prompt`,
`Model`, `Workspace`, con proprietà aggiuntive vietate. Non ha importazione
della history, ID da clonare o adozione. `manage_subagents` ammette solo
`list`, `kill`, `kill_all`. Non è stato trovato un controllo pubblico che
trasformi la copia in una nuova generazione nativa del figlio del nuovo padre.

Il primo ciclo quindi fallisce già la conservazione del contesto di sistema
e del rapporto padre/figlio. Non è stato eseguito un secondo ciclo né
dichiarata la continuità dei grant YAAM. Il MCP qui è un registratore di
protocollo, non il router di isolamento YAAM. Nessun sorgente delle
generazioni comuni, dell'offline o dell'engine è stato modificato.

## Limiti dell'estrazione e delle altre vie

`transcript_full.jsonl` conserva il testo del tool e i suoi argomenti nativi,
ma non esporta `systemInstruction` né l'ID della chiamata/risposta presente
nella richiesta modello. Nel fork, il file di log locale inizia dai nuovi
step; la history precedente viene recuperata internamente dal provider.
Non può quindi essere trattato da solo come un formato completo di export
e import del contesto. La richiesta modello integrale è visibile alla
fixture perché essa è il server modello, non grazie a un'API CLI di export.

Il [comando fork ufficiale](https://antigravity.google/docs/cli/conversations/)
crea una sessione indipendente. La [documentazione dei subagenti](https://antigravity.google/docs/subagents/)
descrive invece l'invocazione di un figlio nuovo senza la history del padre.
La [documentazione resume](https://antigravity.google/docs/cli/commands/resume)
consente ripresa delle conversazioni e importazione dall'app Antigravity,
senza documentare un import sotto un nuovo padre nativo.
La CLI `--help` non espone un'opzione di import della history del figlio.

Per osservare nuovamente il registro del nuovo padre si è tentata una
singola iniezione nativa di `manage_subagents list` tramite il formato
`PreInvocation.injectSteps[].toolCall` documentato. La CLI ha prodotto
`unknown injected step type: <nil>` e ricevuta `Stop: ERROR`, senza una
chiamata modello ulteriore. Il tool non è stato eseguito e il tentativo non
conta come prova del registro né come soluzione al ritiro del padre. Non
sono state ripetute le varianti di arresto PreInvocation del rapporto
precedente. Il formato fallito e la ricevuta sono conservati integralmente.

## Audit e chiusura

```sh
python3 scripts/audit_agy_child_history_transfer.py \
  .cache/parent-reset-native-review/agy-child-history-transfer-1
```

I 23 controlli passati attestano separatamente le parti riuscite e il blocco,
con `requirementFulfilled=false`. Sono conservate 14 richieste modello,
ricevute di kill/idle, metadata MCP e `system-context.diff`.
Evidenza e SHA256 (file locale `evidence/agy-child-history-transfer-followup.json`).

CLI e driver sono terminati con exit 0; server, thread, PID 23418/23420 e
gruppi risultano assenti all'audit finale. Nessuna istanza YAAM esistente
è stata fermata, nessuna configurazione/account utente è stata letta.
Nessun endpoint privato o riavvio padre è stato usato.

La capacità utile dimostrata è la copia integrale della history
conversazionale mediante fork nativo. Il blocco restante è conservarla
**come contesto di un figlio nativo del nuovo padre**, con ruolo di sistema
e attribuzione MCP coerenti. Trattare la copia autonoma come se fosse già
quel figlio, o incollare il log nel prompt, non soddisfa la prova richiesta.

*Session identifiers in these testing notes have been replaced with local labels.*
