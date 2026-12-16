<div align="center">
  <img src="src/assets/app-icon/yaam-dark-tile.png" width="100" alt="Logo di YAAM">
  <h1>YAAM</h1>
  <p><strong>Più agenti, un progetto. Le CLI che usi già.</strong></p>
  <p>
    <a href="https://github.com/JuliusNixi/YAAM/releases/latest"><strong>Scarica YAAM</strong></a>
    &nbsp; · &nbsp; <a href="#primo-progetto">Primo progetto</a>
    &nbsp; · &nbsp; <a href="docs/distribuzione.md">Compila dai sorgenti</a>
    &nbsp; · &nbsp; <a href="LICENSE">AGPL-3.0</a>
  </p>
  <p>macOS &nbsp; • &nbsp; Windows &nbsp; • &nbsp; Linux</p>
</div>

**YAAM è un’app desktop per lavorare con più agenti IA sullo stesso progetto.** Apri una cartella, collega le CLI native dei provider e scegli quale modello usare per ogni attività. Chat, codice, documenti e risultati rimangono organizzati nel progetto, con accessi che puoi gestire per ogni conversazione.

![Interfaccia di YAAM in italiano con la chat sui test CSV, la cronologia del progetto e i modelli assegnati](docs/yaam-chat.png)

*Un progetto di esempio con dati fittizi. La chat `@esempi` definisce i casi da coprire, `@export` scrive la funzione e `@test` verifica il risultato.*

## Cosa puoi fare

| Spazio | Come usarlo |
| --- | --- |
| **Chat** | Affianca conversazioni, assegna attività, segui i sottoagenti e passa un risultato da una chat all’altra. |
| **File e codice** | Esamina le modifiche con Git, apri un terminale, modifica codice e lavora su notebook Jupyter. |
| **Base di conoscenza** | Raccogli specifiche e documentazione. Scegli quali file o cartelle rendere disponibili a ogni chat. |
| **Flusso di lavoro** | Collega agenti, condizioni e strumenti in un flusso visuale. Salvalo nel progetto per eseguirlo di nuovo. |
| **Anteprime** | Controlla documenti, immagini, formule, diagrammi e pagine HTML direttamente dove lavori. |

## Scarica YAAM

Scegli il pacchetto per il tuo computer. [Tutti gli installer, note di rilascio e SHA-256](https://github.com/JuliusNixi/YAAM/releases/latest).

| Sistema | Installer | Installazione |
| --- | --- | --- |
| macOS 15 o successivo | [Apple Silicon](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.1/YAAM-0.0.1-macOS-arm64.dmg) · [Intel](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.1/YAAM-0.0.1-macOS-x64.dmg) | Apri il DMG e trascina YAAM in Applicazioni. |
| Windows 11 | [Intel o AMD a 64 bit](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.1/YAAM-0.0.1-Windows-x64-Setup.exe) | Esegui Setup e segui le istruzioni. È richiesto l’accesso amministratore. |
| Linux · Ubuntu 24.04 | [AMD64](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.1/YAAM-0.0.1-Linux-amd64.deb) · [ARM64](https://github.com/JuliusNixi/YAAM/releases/download/v0.0.1/YAAM-0.0.1-Linux-arm64.deb) | Nella cartella di download esegui `sudo apt install ./YAAM-0.0.1-Linux-$(dpkg --print-architecture).deb`. |

Gli installer includono Electron, il runtime Node.js dell’app, Python e le librerie del motore. Su Linux, APT installa anche le librerie di sistema dichiarate dal pacchetto. Puoi aprire il tuo primo progetto prima di collegare un provider.

**Firma della versione 0.0.1.** Su macOS l’app ha una firma ad hoc, senza Developer ID o notarizzazione Apple. Su Windows l’installer è privo di firma Authenticode dell’editore. Il sistema può mostrare un avviso o bloccare l’apertura. Prima di procedere, [verifica il download](docs/distribuzione.md#verifica-del-download).

## Primo progetto

1. Apri **YAAM → Nuovo progetto** e scegli una nuova cartella.
2. Installa e autentica la CLI del provider che vuoi usare, nello stesso account del sistema operativo.
3. In **Impostazioni → Connettori LLM**, seleziona **Connetti** accanto al provider.
4. Apri una chat, scegli il modello e allega i file che vuoi condividere. Puoi iniziare con una richiesta precisa come «Leggi questa specifica e proponi tre test di accettazione».

| Provider | OpenAI Codex | Claude Code | Grok | Google Antigravity | Qwen Code |
| --- | --- | --- | --- | --- | --- |
| Comando | `codex` | `claude` | `grok` | `agy` | `qwen` |

YAAM usa le CLI native. I modelli disponibili, l’autenticazione, i limiti e gli eventuali costi dipendono dal provider. Puoi collegarne anche uno solo. Le CLI e le credenziali sono esterne al pacchetto.

## Un esempio di collaborazione

Devi aggiungere l’esportazione CSV a un’applicazione. Nella prima chat condividi la specifica e chiedi come trattare le celle vuote e i caratteri accentati. Nella seconda, concedi l’accesso ai file da modificare e passa i requisiti approvati. Infine, fai esaminare a un’altra chat le modifiche e l’esito dei test.

```mermaid
flowchart LR
  A["Specifica"] --> B["Analisi dei casi limite"]
  B --> C["Implementazione"]
  C --> D["Test su CSV di esempio"]
  D --> E{"Verifica"}
  E -- "Da correggere" --> C
  E -- "Approvato" --> F["Consegna"]
```

Per uno scambio occasionale, cita la chat con `@` e scegli i permessi. Per un processo che ripeti spesso, salva i passaggi in **Flusso di lavoro**.

## Dati e accessi

Ogni progetto contiene tre cartelle. In `codebase/` lavori sui file del progetto, in `kb/` organizzi i materiali di riferimento e in `YAAM-data/` trovi conversazioni, workflow e risultati. Le preferenze personali sono in `~/.YAAM`.

Controlla i permessi prima di condividere file o autorizzare comandi. I contenuti che affidi a una CLI possono essere inviati al relativo provider. La trascrizione audio usa un modello locale scaricato al primo utilizzo. Git, browser, compilatori e strumenti specifici dei tuoi progetti possono richiedere installazioni separate.

## Per chi sviluppa

La [guida di distribuzione](docs/distribuzione.md) spiega come avviare YAAM dai sorgenti, verificare gli artefatti e riprodurre le build native. Per segnalare un problema, [apri una issue](https://github.com/JuliusNixi/YAAM/issues) indicando versione, sistema operativo e passaggi per riprodurlo. Rimuovi credenziali e contenuti privati dai log.

YAAM è distribuito con [GNU Affero General Public License, versione 3](LICENSE). Le dipendenze e le risorse grafiche mantengono le [rispettive licenze](THIRD_PARTY.md).
