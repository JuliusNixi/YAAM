# Cancellazione selettiva AGY dei record misti

L'adattatore `engine/native_agy_delete.py`, richiamato da
`native_runtime_delete.sweep`, elimina le copie attribuite ai figli cancellati
anche nel database nativo del padre. Non elimina la storia canonica YAAM né la
prosa autonoma del padre. La prova finale è in
`evidence/native-agy-delete-final.json` (locale)
e `.cache/native-agy-delete-final/report.json`.

## Provenienza e correlazione

I campi provengono dai descrittori protobuf compilati nel
[pacchetto pubblico ufficiale AGY 1.2.12](https://storage.googleapis.com/antigravity-public/antigravity-cli/1.2.12-5784551402897408/darwin-arm/cli_mac_arm64.tar.gz),
già scaricato dalle prove precedenti. Il manifest ufficiale conserva lo SHA512
`92bcd4d1976b570d6f053a1b5716e2f2962c22ca3cf7657a3fcb66b05b0f5523fa2d6f1899f157c09b66abda2c2f81938101ad7cd31845e1eda8f277addc2b8e`.
Il binario non viene eseguito per estrarre lo schema. Il verificatore
`scripts/verify_agy_delete_schema.py` riscontra tutti i campi delle 33 strutture
usate; non occorre una dipendenza protobuf durante l'esecuzione di YAAM.

SHA256 di `engine/native_agy_schema.json`:
`65a00578c6d3927dec11eb984b7d752133a4d470e4a061646dfa03ccd0701b25`.

La selezione richiede la corrispondenza fra database/conversazione padre,
`conversationId`, `spawnStepIndex`, specifica nativa e ID della chiamata. Le
posizioni degli UUID nello spawn distinguono anche figli con specifiche
identiche. I numeri dei campi non sono dedotti dai messaggi. Il lettore conserva
esattamente i byte dei campi non modificati, inclusi quelli sconosciuti.

## Copie e recupero

Sono trattati `steps.step_payload`, la sua copia `metadata`, i payload `Any`
nativi con step di invocazione, le copie dei messaggi in `gen_metadata`, i
transcript breve/integrale e i loro chunk, i risultati per step, i messaggi JSON
con `stepPayload` e le ricevute host `yaam-tui/receipts.jsonl`. I transcript brevi
troncati devono corrispondere esattamente alla versione integrale; il testo di
un frammento non autorizza una cancellazione per somiglianza.

Il lease esclusivo e il controllo dei processi precedono le modifiche condivise.
SQLite opera solo sulla copia privata di `native_sqlite_delete`, mantenendo il
protocollo già verificato per ABA, FIFO e crash fra WAL e pubblicazione. Le
correlazioni durevoli contengono ID e hash, senza prompt. Le copie derivate
pulite sono salvate prima della pubblicazione in una directory host protetta
`.subagent-agy-delete-*.tmp`. Una ripresa completa le pubblicazioni già preparate;
poi può ampliare l'eliminazione ad altri figli. Il commit rimuove lo stage.

Le ricevute host ripulite perdono i vecchi hash di attestazione del transcript e
sono marcate `archivedDataDeleted`: non possono attestare come integra la storia
precedente. Le prove negative e gli originali di fixture restano separati.

## Verifiche finali

- 23 test Python passati in 52,874 secondi: suite AGY nuova, runtime e parent
  deletion. La prova di fault interrompe ciascuna pubblicazione derivata,
  compresi main/chunk, messaggi, output e ricevute, e verifica il recupero.
- Due figli con specifiche identiche, cancellazioni successive e ampliamento
  dopo un'interruzione: UUID superstite e posizione preservati, poi erasure
  completa quando viene cancellato anche il fratello.
- Fixture native reali da `parent-reset-native-review/agy-parent-engine-26`:
  cancellate tre generazioni del figlio selezionato; prosa autonoma del padre
  conservata in 70 campi e righe native dei fratelli identiche byte per byte.
- Nove database e 75 record `gen_metadata` esaminati; nessun
  `prompt_debug_str` non vuoto nei formati reali della prova.
- `native-03`: 14 controlli positivi, compresa la rilettura con la CLI installata
  tramite `--conversation`, exit 0. Sul wire locale il dettaglio MCP originale
  `task-ee46cbcf` è assente e quello del fratello `task-6bfeaee6` rimane.
  La rilettura usa una copia ulteriore, endpoint di modello locale deterministico
  e hook/MCP della vecchia fixture disattivati; non è una nuova prova di MCP o
  dell'interfaccia utente. Modello, effort e modalità di permesso non sono cambiati.
- Gli originali delle fixture sono invariati. Tutti gli 11 PID registrati dalle
  sonde sono assenti; ogni comando, reader e server avviato è stato atteso.
  Hash dei sorgenti invariati durante l'ultima verifica.

Riproduzione principale:

```sh
engine/.venv/bin/python -m unittest tests.test_native_agy_delete tests.test_native_runtime_delete tests.test_native_parent_delete -q
engine/.venv/bin/python scripts/verify_agy_delete_schema.py .cache/agy-public.tar.gz
engine/.venv/bin/python scripts/probe_native_agy_delete.py --source .cache/parent-reset-native-review/agy-parent-engine-26 --output .cache/nuova-prova-agy-delete --marker task-ee46cbcf --retained-marker task-6bfeaee6
```

## Limiti espliciti

Lo schema è attestato sulla distribuzione 1.2.12 e sui formati nativi indicati.
Un'origine ambigua, una copia divergente o un payload non riconosciuto produce
`nativeDeletionPending` prima della pubblicazione del database. Un
`prompt_debug_str` non vuoto non ha ancora una correlazione verificata per step:
il test negativo mantiene il database originale e segnala il blocco. Questi
casi non vengono dichiarati fisicamente cancellati. Nessun padre ritirato viene
rimosso integralmente per aggirare la correlazione, e nessun endpoint privato è
stato chiamato.
