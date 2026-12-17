# Verifica dello Stop nativo Antigravity

> **Aggiornamento, 27 settembre 2026:** il rapporto storico sotto è superato
> dalla prova riuscita di Stop cooperativo mediante PostInvocation e ripresa
> dello stesso UUID con send_message. L'implementazione richiede la ricevuta
> nativa TERMINAL_CUSTOM_HOOK/fullyIdle, attende la fine dell'invocazione e
> ha timeout engine di 25 secondi, prima del limite host di 30 secondi.
> Terminate/Killed rimangono permanenti. Dettagli,
> fonti, prove e limiti: [antigravity-followup.md](antigravity-followup.md).

## Rapporto storico precedente alla verifica di PostInvocation

Verifica del 27 settembre 2026, CLI installata `agy 1.2.12`.

Lo Stop riavviabile di un figlio AGY in esecuzione **non è implementato**:
non è stata trovata una primitiva reversibile disponibile al trasporto
headless esistente. YAAM restituisce subito un errore esplicito e conserva
identità, task, messaggi e stato del figlio. Non inoltra al padre una richiesta
di terminazione permanente. Un figlio già inattivo produce soltanto una
conferma `alreadyStopped`, senza modificare il risultato o la sua risoluzione.

## Evidenze

- `agy --version` ha restituito `1.2.12`. `agy --help` descrive input
  `stream-json` con un turno per messaggio e `--conversation` per riprendere
  una conversazione; non espone un comando per interrompere un figlio.
  `agy help remote-control` offre esclusivamente gestione del daemon;
  fermarlo non sarebbe un controllo sul singolo figlio.
- La [documentazione headless ufficiale](https://antigravity.google/docs/cli/headless/)
  specifica messaggi `user` sequenziali. `control_request` e
  `control_response` terminano la sessione con un risultato `ERROR` e codice
  2. `--conversation` avvia un nuovo processo; non fornisce un'interruzione
  mirata sul trasporto vivo.
- La [documentazione dei subagenti](https://antigravity.google/docs/subagents?tab=cli)
  distingue `Idle`, riattivabile con un messaggio e contesto conservato, da
  `Killed`, permanente. L'invio di un messaggio non è una ricevuta di arresto.
- Il [pannello `/agents`](https://antigravity.google/docs/cli/commands/agents/)
  associa `K` alla terminazione del figlio e dei suoi discendenti. Non è
  un'alternativa riavviabile.
- Il [riferimento CLI](https://antigravity.google/docs/cli/reference/)
  documenta `/clear`, `/rewind`, `/fork` e `/resume` come comandi TUI. Non è
  stata verificata una API headless per sostituire il contesto di un figlio
  vivo. Gli esempi del [SDK](https://antigravity.google/docs/sdk/subagents)
  configurano una propria istanza agente, senza esporre un collegamento alla
  sessione `agy` esistente.

## Correzioni e test

`engine/native_subagent_control.py` distingue una ricevuta nativa riuscita di
`terminate_agent` dallo Stop: registra la terminazione permanente e rifiuta
una successiva riattivazione. La chiamata iniziata, il risultato assente e
il risultato fallito non attestano la terminazione. Il parser AGY applica la
stessa distinzione a `Killed`; eventi di completamento tardivi non cancellano
la terminazione. `cancelled`/`canceled` non vengono interpretati come prova
di riavviabilità.

`tests/test_antigravity_native_stop.py` verifica questi casi, la conservazione
della risoluzione per figli già inattivi e la consegna nativa sul medesimo
figlio dopo un rifiuto dello Stop. Questi sono test del controllo e del parser,
non una prova reale di arresto e ripresa.

Esiti osservati: 30 test passati eseguendo `tests.test_antigravity_native_stop`
e `tests.test_native_subagent_controls`; 96 test passati eseguendo le suite
`tests.test_antigravity`, `tests.test_antigravity_connection`,
`tests.test_antigravity_permissions`, `tests.test_antigravity_retry`,
`tests.test_antigravity_slash` e `tests.test_antigravity_usage`.

La prova con il binario reale è stata eseguita in una directory temporanea
del repository, con configurazione separata e limite di 25 secondi, senza
caricare conversazioni o credenziali esterne. Il processo ha restituito
un evento terminale `result` con `status=ERROR`, errore
`authentication failed or timed out`, nessun ID conversazione e codice
di uscita 1. È terminato prima dell'evento `init`: non dimostra né il rifiuto
di `control_request` della CLI installata né un ciclo reale Stop/ripresa.
Il comportamento del protocollo riportato sopra deriva dalla documentazione
ufficiale. Nessun processo di prova è rimasto attivo.
