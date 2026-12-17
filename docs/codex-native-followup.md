# Codex: alternative native per input originale e reset del figlio

Prove reali del 27 settembre 2026, CLI `codex-cli 0.154.0`, provider `openai`,
modello `gpt-6-astra`, effort configurato `ultra`. **Nessuna delle alternative
provate espone l'incarico iniziale in chiaro o consente di sostituire il contesto
dello stesso figlio nativo.** Non è stato cambiato modello, provider o effort,
né modificata la CLI globale. Non sono stati aggiunti backend sostitutivi.

## Evidenza nuova rispetto allo smoke precedente

1. `features.multi_agent_v2=false`, sia nel file di configurazione isolato sia
   negli override di `thread/start`, **non seleziona v1 per questo modello**.
   `codex features list` conferma il valore `false`, ma il figlio espone
   `canAcceptDirectInput=false` e il provider lo identifica come multi-agent v2.
   Il catalogo del modello scaricato dalla stessa CLI contiene
   `multi_agent_version: "v2"`. Questo è coerente con la selezione osservata;
   non prova che ogni altro modello ignori il flag nello stesso modo.
2. La cronologia `legacy` viene effettivamente creata e conservata anche nel
   figlio, ma non cambia il protocollo né i permessi di input. La cronologia
   `paginated` produce lo stesso rifiuto.
3. Sono state tentate quattro API native, con parametri ricavati dallo schema
   generato dalla CLI: `thread/compact/start`, `thread/revert`,
   `thread/rollback`, `thread/inject_items`. Tutte e quattro vengono rifiutate
   **prima di modificare la cronologia** in tutte e tre le prove. Anche la
   compattazione manuale è quindi indisponibile; non era sufficiente provare
   soltanto `thread/revert`.
4. `fork_turns="1"` viene realmente accettato nello spawn e riporta il token
   privato del padre nel successivo richiamo del figlio. L'incarico diretto
   resta cifrato, sia nell'hook sia nell'evento originale. Il fork non risolve
   la visibilità e non rispetterebbe l'isolamento del prodotto.
5. Dopo ciascuna serie di rifiuti, il padre ricorda il proprio token e riattiva
   **lo stesso UUID figlio** mediante `followup_task`; il figlio termina
   regolarmente e ricorda il vecchio token. Il token destinato all'iniezione
   rifiutata non compare. Non viene creato un figlio sostitutivo.

Il catalogo riporta anche `multi_agent_reasoning_effort: "xhigh"`; il test non
lo imposta. Gli argomenti dello spawn non contengono override di modello o
effort e i metadata del thread figlio, prima e dopo i controlli, riportano
`gpt-6-astra` / `ultra`. I metadata sono configurazione osservata, non telemetria
del ragionamento interno del servizio.

## Matrice delle prove concluse

Tutte usano una nuova home della CLI e una nuova cartella di lavoro. Viene
collegato solo il file standard di login senza copiarlo o stamparlo. Nessuna
cronologia utente o istanza YAAM aperta viene letta o modificata.

| Run in `.cache/codex-native-followup-*` | Flag v2 richiesto | Cronologia reale | Fork reale | PID | Durata | Uscita |
| --- | --- | --- | --- | --- | --- | --- |
| `v1-legacy` | false | legacy | none | 32984 | 26,71 s | 0 |
| `v1-paginated-fork1` | false | paginated | 1 | 33533 | 33,80 s | 0 |
| `v2-paginated` | true | paginated | none | 33830 | 35,80 s | 0 |

Il nome `v1` indica il tentativo tramite flag; **il protocollo effettivo era
v2 in tutte le righe**. Ogni processo è stato atteso fino all'uscita zero,
senza terminazione forzata. È stata verificata anche l'assenza dei rispettivi
gruppi di processi dopo l'uscita.

| Run | Padre | Unico figlio |
| --- | --- | --- |
| `v1-legacy` | `ID-01` | `ID-02` |
| `v1-paginated-fork1` | `ID-03` | `ID-04` |
| `v2-paginated` | `ID-05` | `ID-06` |

Le dodici risposte RPC di rifiuto contengono tutte:

```json
{"code":-32600,"message":"direct app-server input is not allowed for multi-agent v2 sub-agents"}
```

Nell'evento originale del figlio `agent_message`, `content` contiene
`input_text` per l'intestazione `NEW_TASK` ed `encrypted_content` per l'incarico.
Il ciphertext coincide esattamente con `PreToolUse.tool_input.message` dello
spawn. Il testo completo dell'incarico non compare nelle letture del figlio.
La presenza del vecchio token nella risposta finale non viene confusa con
l'accesso all'incarico iniziale.

## Riproduzione e artefatti

Il probe effettua chiamate reali all'account autenticato ed è opt-in:

```sh
python3 scripts/probe_codex_native_followup.py --mode v1 --history legacy
python3 scripts/probe_codex_native_followup.py --mode v1 --history paginated --fork-turns 1
python3 scripts/probe_codex_native_followup.py --mode v2 --history paginated
```

Ogni invocazione crea una directory nuova. L'uscita zero significa
`diagnosticsComplete=true`, non supporto delle operazioni negate.
`--mode v1` imposta il flag v2 a false; non promette di selezionare v1.

Ogni run conserva `requests.json`, `events.jsonl`, `hooks.jsonl`, `features.txt`,
lo schema nativo in `schema/`, `result.json`, `audit.json` e snapshot prima/dopo
ogni operazione. Il confronto della cronologia usa tutte le pagine disponibili;
lo snapshot legacy comprende anche i turni di `thread/read`.

La sintesi persistita e le dodici risposte RPC si trovano in
`evidence/codex-native-followup.json` (locale).
Il replay degli eventi reali attraverso `CodexProtocol` e
`CodexAssignmentCapture` è in
`evidence/codex-native-followup-capture.json` (locale):
`input` e `original_input` rimangono vuoti; le due prove con fork `none`
registrano correttamente `availability=encrypted`. La prova con fork `1` non
viene accettata come assegnazione originale isolata. Nessun testo successivo
o testo ereditato viene promosso a incarico originale.

Sono passati i sette test di `tests/test_codex_assignment.py`, oltre alle
asserzioni su wire log, invariabilità delle cronologie, sentinelle, un solo
figlio, stesso PID e chiusura dei processi. `engine/codex_assignment.py` non
richiedeva modifiche per i payload effettivamente osservati.

## Integrazione nel controller comune

Il controller ora rende esplicito e anticipato il rifiuto della capacità.
In `NativeContextControl.event`, ramo `phase == "read"`, dopo il controllo
dell'UUID e prima di richiedere i turni è stato aggiunto:

```python
elif thread.get("canAcceptDirectInput") is False:
    self._reply(
        item, ok=False, contextChanged=False,
        detail=("This native child does not accept direct context changes. "
                "The provider context was left unchanged."),
    )
```

Il confronto usa esattamente `False`: `None` significa capacità non disponibile,
per esempio su un thread non caricato, e non prova il divieto. Le regressioni
in `tests/test_native_context_control.py` verificano entrambe le risposte:
il rifiuto non invia letture aggiuntive né mutazioni e lascia intatto il
checkpoint host; la capacità sconosciuta prosegue con il normale controllo.

Non è stato usato `thread/resume.history`: lo schema locale lo dichiara
`[UNSTABLE] FOR CODEX CLOUD - DO NOT USE`. `thread/fork` crea una nuova identità,
quindi non è un reset dello stesso figlio. Non sono state alterate cronologie
su disco, cataloghi dei modelli, payload cifrati o implementazione della CLI.

## Fonti ufficiali e limite della conclusione

La [documentazione OpenAI sul multi-agent ospitato](https://developers.openai.com/api/docs/guides/responses-multi-agent)
descrive i messaggi `agent_message` come cifrati e distingue le azioni di
collaborazione eseguite dal servizio. Indica inoltre che `/responses/compact`
non è supportato in modalità multi-agent; la compattazione automatica è
gestita separatamente per ogni agente. Questo non equivale a un reset manuale
del figlio con un checkpoint fornito da YAAM.

La [documentazione OpenAI App Server](https://learn.chatgpt.com/docs/app-server)
descrive `thread/compact/start` come avvio asincrono della compattazione e
`thread/inject_items` come aggiunta di item. Per i parametri effettivamente
supportati e i rifiuti sul figlio fa fede lo schema e il wire log della CLI
installata: la pagina pubblica contiene descrizioni della cronologia paginata
che non coincidono con la disponibilità osservata in 0.154.0.

La conclusione è limitata a questo account, versione CLI e modello, senza
generalizzarla a tutti i protocolli Codex storici. Mantenendo questi vincoli,
le alternative provate non superano i due limiti. Cifrare meno, cambiare
modello o creare un nuovo thread non costituiscono una funzionalità nativa
verificata dello stesso figlio.

*Session identifiers in these testing notes have been replaced with local labels.*
