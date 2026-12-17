# Contesto residente dei figli Claude e Qwen

Verifica del 27 settembre 2026. Requisito: sostituire il contesto già
residente di un figlio nativo con **il testo esatto del riassunto YAAM**,
preservando identità, processo, modello ed effort. La verifica non ha trovato
un'operazione host pubblica che soddisfi questo contratto in Claude Code
`2.1.283` o Qwen Code `0.24.1`. Non è stata aggiunta un'integrazione di
sostituzione per questi provider.

## Claude Code

Esaminato `sdk.d.ts` del pacchetto ufficiale
[`@anthropic-ai/claude-agent-sdk` versione `0.3.283`](https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-0.3.283.tgz),
oltre al [controller Python ufficiale](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py).
La union TypeScript `SDKControlRequestInner` elenca i controlli del protocollo:
include `interrupt`, `get_context_usage`, `rewind_files`, `stop_task` e i
controlli di configurazione/MCP. Non include sostituzione di messaggi,
riassunto imposto o compattazione mirata al figlio. `rewind_files` ripristina
file; non riscrive la conversazione.

Il catalogo restituito dalla CLI reale descrive `compact` con un argomento
di istruzioni per la sintesi. Anche il [riferimento dei comandi](https://code.claude.com/docs/en/commands)
documenta `/compact [instructions]`: il modello genera il riassunto. Il testo
inviato come istruzioni non è un nuovo contesto installato dal protocollo.
`/clear` apre una nuova conversazione; il tipo SDK
`SDKConversationResetMessage` porta `new_conversation_id`. Non preserva
l'identità richiesta.

Gli [hook ufficiali](https://code.claude.com/docs/en/hooks#precompact)
non forniscono un'alternativa: `PreCompact` può bloccare la compattazione e
riceve le istruzioni; `PostCompact` riceve il riassunto prodotto ma non può
modificare l'esito. Non è stato usato un prompt per chiedere al modello di
dimenticare né una modifica del JSONL sul disco: nessuno dei due dimostra
la sostituzione della memoria già caricata nel processo nativo.

## Qwen Code

Il [dispatcher ufficiale](https://github.com/QwenLM/qwen-code/blob/main/packages/cli/src/nonInteractive/control/ControlDispatcher.ts)
instrada `initialize`, `interrupt`, `continue_last_turn`, `set_model`,
`set_effort`, `supported_commands`, `get_context_usage`,
`get_available_models`, `get_usage_info`, `can_use_tool`,
`set_permission_mode` e `mcp_server_status`. Il ramo predefinito rifiuta
ogni sottotipo sconosciuto. I [tipi del protocollo](https://github.com/QwenLM/qwen-code/blob/main/packages/cli/src/nonInteractive/types.ts)
non dichiarano un controllo per sostituire la cronologia o installare un
riassunto nel figlio.

Il comando nativo [`/compress`](https://github.com/QwenLM/qwen-code/blob/main/packages/cli/src/ui/commands/compressCommand.ts)
esiste anche fuori dalla TUI, ma passa l'argomento come `customInstructions`
a `tryCompressChat`; le istruzioni sono limitate a 2.000 caratteri.
Nel [servizio di compattazione](https://github.com/QwenLM/qwen-code/blob/main/packages/core/src/services/chatCompressionService.ts),
`CompressOptions` non accetta un riassunto pronto. Il servizio costruisce
un prompt di sintesi, esegue una richiesta al modello e prende
`summaryResult.text` come riassunto. Gli hook `PreCompact` aggiungono altre
istruzioni alla stessa richiesta. `composePostCompactHistory` assembla poi
la nuova cronologia con il testo generato e gli allegati previsti dal provider.
Non è un setter del riassunto YAAM.

Il fatto che il core possieda metodi interni per cambiare una cronologia
non li rende RPC disponibili sul processo CLI esistente. Non è stato
aggiunto codice in-process al provider né sostituito l'eseguibile.

## Prova reale e riproducibilità

Eseguire dalla propria installazione:

```sh
python3 scripts/probe_child_context_protocol.py \
  --report docs/evidence/native-child-context-probe.json
```

La prova avvia le due CLI installate in directory temporanee distinte, con
`--bare`, configurazione isolata e credenziali fittizie verso loopback.
Invia soltanto messaggi del protocollo di controllo: nessun turno del
modello, creazione di figlio o lettura di conversazioni esistenti. Dopo
`initialize`, prova i nomi `compact`, `replace_history`, `set_messages`;
questi nomi sono sonde negative, non API inventate usate dall'applicazione.
Il report salva soltanto ricevute e metadati pertinenti.

Entrambe le CLI hanno confermato `initialize`, rifiutato tutti e tre i
sottotipi e terminato con codice 0 dopo EOF. Claude ha restituito errori
`Unsupported control request subtype`; Qwen errori
`Unknown control request subtype`. Il
report osservato (file locale `evidence/native-child-context-probe.json`) contiene PID,
versioni e risposte. Ogni processo è stato atteso fino all'uscita.

Queste sonde confermano i rifiuti delle versioni installate, non enumerano
tutte le eventuali API private e non simulano un figlio con un contesto
reale. La conclusione sul contratto supportato deriva dai controlli
pubblici e dal codice di compattazione citati sopra. Non è stato eseguito
un ciclo di sostituzione riuscito: il requisito resta non soddisfatto per
Claude e Qwen.
