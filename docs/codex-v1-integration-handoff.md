# Raccordi condivisi Codex v1

Integrazione implementata in `engine/codex_catalog.py`, `codex_permissions.py` e
`codex_assignment.py`. Il nuovo catalogo proviene da `codex debug models` a ogni
nuovo processo e cambia solo `multi_agent_version`; non usa cataloghi dei test.

Il raccordo in `engine/file_access_hook.py` è stato autorizzato e implementato
nella stessa integrazione. Dettagli e risultati aggiornati nel
[rapporto di produzione](codex-v1-production.md). I requisiti applicati sono:

- `subagent_call_boundary` deve normalizzare anche il prefisso nativo
  `multi_agent_v1`, con e senza `__`. Hook osservati reali: `spawn_agent`,
  `multi_agent_v1wait_agent`, `multi_agent_v1send_input`. Gli strumenti scoperti
  in code mode si chiamano `multi_agent_v1__spawn_agent`, ecc.
- Lo spawn v1 espone `message`, `fork_context`, `agent_type`, `model`,
  `reasoning_effort`; non espone `task_name` o `description`. Non aggiungere
  argomenti inesistenti. Accettare `fork_context is False` come isolamento
  esplicito, continuando a rifiutare `true` e valori ambigui. Per v2 conservare
  `fork_turns == 'none'`. Il nome specifico è obbligatorio **prima** dello spawn
  nella prima riga `[YAAM task title] Titolo specifico` del messaggio nativo,
  con task nelle righe seguenti; l'engine lo usa come titolo iniziale e il MCP
  YAAM lo conferma appena disponibile l'UUID. Il gate rifiuta titolo mancante
  o generico. Gli override modello/effort devono restare soggetti al
  confronto con il padre.
- I controlli figli/archivi vanno applicati ai nomi normalizzati, compreso
  `send_input`. Non introdurre eccezioni al routing MCP.

Gli hook v1 figli osservati includono `agent_id` e `session_id` del padre:
`native_child_scope` può usare l'UUID autenticato già supportato. Servono prove
engine reali dopo il raccordo; un esito sintetico non attesta inferenza remota.
Le prove sono ora concluse e riportate nel documento di produzione.

Il hint v1 risiede in `engine/codex_assignment.py` e viene inserito dal solo
adapter Codex; `providers.py` non è stato modificato. Per il raccordo comune
delle generazioni degli altri provider, il hint condiviso può aggiungere:
"When a subagent record exposes nativeActiveId, use that ID for the provider's
native tools. Keep id as its logical YAAM identity for read_subagent,
report_subagent_name and resolve_subagent. Never reactivate retiredNativeIds."
Questo raccordo resta al proprietario del hint comune; Codex v1 conserva lo
stesso UUID nei reset verificati.
