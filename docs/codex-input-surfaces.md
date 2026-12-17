# Codex: riesame dell'input iniziale e selezione del catalogo

Verifica del 27 settembre 2026, `codex-cli 0.154.0`, provider `openai`,
modello `gpt-6-astra`, effort configurato `ultra`. **Il successivo test remoto
con catalogo v1 ha restituito l'incarico originale in chiaro, legato al figlio
nativo.** Risultati, limiti e prove riproducibili sono nel
[rapporto della sonda](codex-catalog-native-probe.md). Le sezioni seguenti
documentano il riesame iniziale, precedente a quella prova.
Nessuna modifica al codice di produzione, alla CLI globale o all'istanza YAAM.

Il [riesame riproducibile](../scripts/audit_codex_input_surfaces.py) usa i tre
run nativi già conclusi; non avvia agenti né ripete le chiamate al modello.
L'evidenza JSON (file locale `evidence/codex-input-surfaces.json`) registra hash e righe
originali. Le assegnazioni sono agli eventi 71, 61 e 63 rispettivamente dei
run `v1-legacy`, `v1-paginated-fork1` e `v2-paginated`: ogni payload conserva
`input_text` per l'intestazione e `encrypted_content` per l'incarico, identico
al `message` del primo hook `PreToolUse`. I successivi `NEW_TASK` prodotti da
`followup_task` non vengono confusi con l'assegnazione iniziale.

Le superfici aggiuntive dello schema generato dalla CLI non forniscono una
soluzione dimostrata:

- `rawResponse/completed` espone soltanto `responseId`, `threadId`, `turnId`,
  `usage` e `usageMetadata`; gli eventi reali rispettano questo schema.
- `subAgentActivity` lega UUID e call ID, ma non ha un campo `prompt`.
  `collabAgentToolCall.prompt` è opzionale e nullo ammesso: la sua presenza
  nello schema non dimostra che il percorso v2 lo produca in chiaro.
- `thread/timeline/list` restituisce ancora `ThreadItem` per gli item normali.
  `thread/searchOccurrences` cerca messaggi già visibili. Nessuno dei parametri
  di lettura esaminati documenta un'opzione per ottenere il testo cifrato in chiaro.
- La documentazione di `SubagentStart` non include l'incarico; `UserPromptSubmit`
  riguarda il prompt utente. La telemetria `otel.log_user_prompt` documenta
  questi input, senza promettere la busta originale di un figlio v2.
  Sono verifiche documentali, non nuovi test runtime dei due hook o di OTel.
  Fonti: [Hooks](https://learn.chatgpt.com/docs/hooks) e
  [telemetria](https://learn.chatgpt.com/docs/agent-approvals-security).

La documentazione [Responses multi-agent](https://developers.openai.com/api/docs/guides/responses-multi-agent)
conferma la cifratura di `agent_message`. Anche la diversa
[Agents API](https://developers.openai.com/api/docs/guides/agents-api/multi-agent)
ammette item di coordinamento senza contenuto: non costituisce una soluzione
verificata per questa CLI, né è stata introdotta come backend alternativo.

## Pista nuova: catalogo locale v1

`model_catalog_json` è un'opzione ufficiale caricata all'avvio:
[riferimento](https://learn.chatgpt.com/docs/config-file/config-reference) e
[configurazione avanzata](https://learn.chatgpt.com/docs/config-file/config-advanced).
In `.cache/codex-input-catalog-v1` è stato copiato il catalogo della precedente
prova isolata e cambiato **un solo campo**:
`models/0/multi_agent_version`, da `v2` a `v1`. Slug, istruzioni, effort,
capacità e tutte le altre voci del catalogo sono rimasti identici.
La nuova home imposta `model=gpt-6-astra`, `model_provider=openai`,
`model_reasoning_effort=ultra`, `features.multi_agent=true` e
`features.multi_agent_v2=false`.

`codex debug models` termina con codice 0 e restituisce il modello con
`multi_agent_version=v1`. Anche `codex debug prompt-input` termina 0. Questo
prova l'accettazione e l'uso locale del catalogo; **non prova compatibilità
remota, creazione del figlio, effort effettivo o input leggibile**.
I PID 33959, 33960 e 33961 sono terminati; tutti i gruppi risultano assenti.
Evidenza e hash (file locale `evidence/codex-catalog-selection.json`).

È stata controllata anche la configurazione del summarizer: usando il
catalogo originale v2, aggiungere `agents.enabled=false` e
`features.multi_agent=false` rimuove i messaggi developer `multi_agent_role`
e `multi_agent_mode` dal dump locale (5 item diventano 3). I PID 34752 e
34804 terminano 0 senza gruppi residui. Il dump non contiene le definizioni
degli strumenti della richiesta: la loro assenza remota rimane da verificare.

## Pista del rewrite e requisito mancante nella verifica iniziale

La documentazione Hooks permette la sostituzione degli argomenti dei tool
locali attraverso `hookSpecificOutput.updatedInput` con
`permissionDecision=allow`, e cita `spawn_agent` tra i tool coperti.
Non stabilisce però che `collaboration.spawn_agent` v2 accetti un `message`
in chiaro al posto del token cifrato. Questa pista resta **non verificata**;
non è stata inserita una sostituzione automatica in YAAM. Se venisse accettata,
varrebbe per una nuova assegnazione host registrata, non per il recupero
retroattivo del messaggio del modello.

Alla conclusione della verifica iniziale mancava una prova nativa autenticata
della pista catalogo, con unico figlio,
stesso provider/modello/effort e confronto dell'incarico ricevuto con quello
registrato. La sottochat dispone dell'accesso a YAAM e alla skill OpenAI Docs,
ma non al login/config utente; nell'ambiente non sono presenti API key.
Non sono state seguite le symlink dei login delle prove precedenti. La verifica
automatica ha inoltre negato la lettura diretta di `~/.local/bin/codex`;
sono stati usati soltanto i suoi comandi pubblici in una home vuota.

La prova remota successiva ha fornito una fonte nativa dell'assegnazione
leggibile, legata al figlio e alla chiamata di spawn. Non ha verificato il reset
remoto né fornito telemetria separata del modello/effort del figlio. Un echo
del modello o una semplice dichiarazione nel catalogo non sono stati usati
come prova dell'incarico originale. L'audit storico offline termina 0 e non
avvia processi persistenti:

```sh
python3 scripts/audit_codex_input_surfaces.py --output docs/evidence/codex-input-surfaces.json
```
