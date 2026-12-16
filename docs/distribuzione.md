# Distribuire YAAM

Per usare l’applicazione, scegli un [installer nella pagina delle release](https://github.com/JuliusNixi/YAAM/releases/latest). La compilazione richiede una macchina o un runner per ogni sistema e architettura. Il pacchetto contiene un interprete CPython indipendente e le dipendenze native del sistema di destinazione.

## Verifica del download

Scarica l’installer e il file `SHA256SUMS` della **stessa versione**. Confronta il risultato con la riga che riporta il nome del file scaricato.

| Sistema | Comando di esempio |
| --- | --- |
| macOS | `shasum -a 256 YAAM-0.0.1-macOS-arm64.dmg` |
| Windows PowerShell | `Get-FileHash .\YAAM-0.0.1-Windows-x64-Setup.exe -Algorithm SHA256` |
| Linux | `sha256sum YAAM-0.0.1-Linux-amd64.deb` |

Con GitHub CLI puoi verificare anche la provenienza dell’artefatto. Sostituisci il nome con quello dell’installer che hai scaricato.

```sh
gh attestation verify YAAM-0.0.1-macOS-arm64.dmg --repo JuliusNixi/YAAM
```

In caso di errore, interrompi l’installazione. La verifica della provenienza su GitHub è distinta dalla firma dell’editore. La versione 0.0.1 usa la firma ad hoc di macOS, senza notarizzazione, e non ha una firma Authenticode di YAAM per Windows. Le policy del sistema possono impedire l’apertura. Consulta la [guida Apple](https://support.apple.com/it-it/102445) o il responsabile del dispositivo.

## Sviluppo dai sorgenti

Per Windows consulta la [guida dedicata](installazione-windows.md). Per macOS o Linux servono Node.js 24 con npm, Git, Python 3.12 e gli strumenti di compilazione nativi. Su macOS installa gli strumenti da riga di comando di Xcode. Su Ubuntu 24.04 prepara il backend GTK per le finestre Python.

```sh
sudo apt install build-essential pkg-config python3.12-dev python3.12-venv libcairo2-dev libgirepository1.0-dev gir1.2-gtk-3.0 gir1.2-webkit2-4.1 libarchive13t64 libasound2t64 libnss3 libgbm1
```

Su **Mac Intel**, installa anche Rust e OpenSSL 3. Con Homebrew esegui `brew install rust openssl@3` e poi `export OPENSSL_STATIC=1 OPENSSL_DIR="$(brew --prefix openssl@3)"` nella shell usata per l’installazione. Questi strumenti servono solo per compilare dai sorgenti.

In una cartella nuova, usando un profilo distinto da quello di lavoro se YAAM è già in esecuzione, avvia la versione di sviluppo.

```sh
git clone https://github.com/JuliusNixi/YAAM.git
cd YAAM
python3.12 -m venv engine/.venv
lock=$(node -p "process.platform === 'linux' ? 'linux' : process.platform + '-' + process.arch")
engine/.venv/bin/python -m pip install --require-hashes -r "packaging/$lock.lock"
engine/.venv/bin/python -m pip check
npm ci --include=dev --include=optional
npm test
npm start
```

L’avvio dai sorgenti usa `engine/.venv`. L’app installata cerca Python nelle proprie risorse. Non modificare la cartella dell’app installata per aggiungere librerie ai tuoi progetti. Configura invece un ambiente del progetto.

## Build nativa

Usa un nuovo checkout. Il postinstall di sviluppo personalizza Electron su macOS, mentre la build di distribuzione parte dall’eseguibile originale. Il comando di build rifiuta directory di output preesistenti. Servono Node.js 24 e Python 3.12 o successivo nel PATH. I [runner e i prerequisiti](../.github/workflows/release.yml) costituiscono la configurazione di riferimento.

```sh
npm ci --include=dev --include=optional --ignore-scripts
node packaging/files.cjs --check
npm run release:build
```

| Sistema | Strumenti aggiuntivi | Artefatto in `dist/` |
| --- | --- | --- |
| macOS 15+ Apple Silicon o Intel | Command Line Tools per Xcode, codesign e hdiutil. Su Intel servono anche Rust e OpenSSL 3 con librerie statiche per compilare `cryptography` | Immagine DMG con app e collegamento ad Applicazioni |
| Windows x64 | PowerShell 7 (`pwsh.exe`), Inno Setup 6.3 o successivo | Setup EXE con i prerequisiti Microsoft |
| Ubuntu 24.04 AMD64 o ARM64 | Dipendenze GTK indicate sopra, dpkg-deb e xz | Pacchetto DEB con voce nel menu e comando `yaam` |

Il workflow **Native installers** si avvia manualmente dalla scheda **Actions**. Esegue la build, installa il risultato su un runner dedicato e prova l’avvio in un profilo temporaneo con un nuovo progetto. Su Windows e Linux controlla anche la disinstallazione. Il job finale verifica i cinque artefatti, calcola gli SHA-256 e registra le attestazioni di provenienza. Il workflow non pubblica una release automaticamente.

Per replicare i controlli dopo l’installazione su una macchina di prova, passa a `node packaging/smoke.cjs` il percorso del bundle `YAAM.app`, della cartella che contiene `YAAM.exe` o di `/opt/YAAM`. L’opzione `--headless` limita il test a runtime, dipendenze, progetto e rendering. Il test completo richiede una sessione grafica.

## Manutenzione della distribuzione

- `package.json` elenca in `files` i sorgenti, gli strumenti e i test necessari. `packaging/files.cjs` include anche il lockfile e i metadati Git del progetto. Esegui `node packaging/files.cjs --export <cartella-nuova>` per esportare solo la selezione. `--check` confronta l’elenco con l’indice Git e segnala anche i file in più.
- Aggiorna i requisiti Python in `engine/requirements.txt` e `packaging/requirements.in`. Rigenera i lockfile con `uv pip compile --generate-hashes --no-header --no-annotate --python-version 3.12.16 --python-platform <target> --only-binary onnxruntime,ctranslate2,av,pypandoc-binary,pymupdf,numpy,lxml,tokenizers,pyobjc-core,pyobjc-framework-Cocoa,pyobjc-framework-Quartz,pyobjc-framework-WebKit packaging/requirements.in -o <lockfile>`. Usa le piattaforme definite in `packaging/runtime.py`. Per i target Apple imposta `MACOSX_DEPLOYMENT_TARGET=15.0` prima di risolvere le dipendenze. Verifica entrambe le architetture prima di condividere il lockfile Linux.
- Mantieni allineati versione, lockfile, riferimenti nel README e tag. Scarica gli artefatti di **una sola esecuzione** riuscita sul commit da pubblicare. Riuniscili in una cartella vuota e verifica i file con `node packaging/checksums.cjs <cartella>` e `gh attestation verify`. Crea la release in bozza sullo stesso commit e pubblicala dopo aver controllato gli allegati.

La selezione pubblica comprende i test di distribuzione, primo avvio e traduzione. I comandi per le suite di sviluppo estese richiedono il checkout di sviluppo con le rispettive fixture. Progetti, profili, ambienti virtuali, report e campioni locali non sono parte della distribuzione.
