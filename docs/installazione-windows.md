# YAAM su Windows

Per l’installazione normale scarica [YAAM per Windows x64](https://github.com/JuliusNixi/YAAM/releases/latest), [verifica il download](distribuzione.md#verifica-del-download) e avvia il file Setup. L’installer include il runtime dell’app, Python, Visual C++ e WebView2. L’avvio avviene dal menu Start. Le istruzioni seguenti sono destinate a chi vuole eseguire il codice direttamente dai sorgenti.

Questa procedura avvia dai sorgenti YAAM 0.0.1 su **Windows 11 x64 (Intel o AMD)**. La prima installazione richiede Internet. Per provare l’interfaccia, il terminale e i progetti basta il PC. Per una chat con un modello serve anche la CLI di un provider autenticata sullo stesso account Windows.

## 1. Preparare il PC

Se sul PC usi già YAAM, accedi con un altro utente Windows o usa una VM dedicata. Le preferenze di YAAM si trovano in `%USERPROFILE%\.YAAM` e anche le CLI conservano l’accesso per utente. Una seconda cartella dei sorgenti, da sola, condivide queste impostazioni.

Installa **Node.js 24.x** scegliendo il file che termina in **`-x64.msi`**. Lascia selezionati npm e l’aggiunta al PATH. Node esegue gli strumenti di build, mentre il progetto scarica la propria versione di Electron. [Download ufficiale di Node.js 24](https://nodejs.org/download/release/latest-v24.x/)

Apri PowerShell e installa uv per gestire Python e il runtime Visual C++ x64 usato dalle librerie native, fra cui il motore di trascrizione. [Installazione di uv](https://docs.astral.sh/uv/getting-started/installation/) · [Requisiti di CTranslate2](https://opennmt.net/CTranslate2/installation.html)

```powershell
winget install --id astral-sh.uv --exact --source winget
winget install --id Microsoft.VCRedist.2015+.x64 --exact --source winget
```

Chiudi e riapri PowerShell. Verifica che il primo comando mostri `v24.x.x win32 x64` e che gli altri due stampino la versione.

```powershell
node -p "process.version + ' ' + process.platform + ' ' + process.arch"
npm.cmd --version
uv --version
```

## 2. Clonare i sorgenti e installare le dipendenze

Con Git installato, esegui i comandi seguenti una riga alla volta. Se un comando segnala un errore, risolvilo prima di proseguire. Per un’altra installazione scegli una nuova destinazione.

```powershell
$app = Join-Path $env:USERPROFILE 'YAAM-prova\app'
git clone https://github.com/JuliusNixi/YAAM.git $app
Set-Location -LiteralPath $app
Get-Item package.json, package-lock.json, engine\requirements.txt
uv venv --managed-python --python 3.12 .\engine\.venv
$py = '.\engine\.venv\Scripts\python.exe'
uv pip install --python $py --require-hashes -r .\packaging\win32-x64.lock
uv pip check --python $py
npm.cmd ci --include=dev --include=optional
```

YAAM cerca Python in `engine\.venv\Scripts\python.exe`. Python 3.12 dispone del pacchetto QuickJS precompilato per Windows x64. Il manifest Python include le dipendenze RDP, audio, documenti, notebook, MCP e il terminale Windows (`pywinpty`). Il lockfile npm seleziona Electron e i moduli nativi della piattaforma. [QuickJS per CPython 3.12 su Windows](https://pypi.org/project/quickjs/1.19.4/)

## 3. Verificare e avviare YAAM

Dalla stessa PowerShell esegui il test di primo avvio. Crea profili temporanei, inizializza le lingue e verifica le preferenze attraverso il motore Python. Attendi il riepilogo con zero test falliti.

```powershell
node --test .\tests\first-start.test.js
npm.cmd start
```

Il primo avvio compila il CSS e può scaricare Electron. Nella finestra di YAAM scegli **Nuovo progetto** e indica una nuova cartella, per esempio `YAAM-prova\Progetto-01` nella tua cartella utente, accanto ad `app`. Chiudi e riapri il progetto. Al suo interno devono esserci `kb`, `codebase` e `YAAM-data`. Nella sezione File apri un terminale PowerShell ed esegui `Get-Location`. Il percorso deve finire in `Progetto-01\codebase`.

Per gli avvii successivi basta aprire PowerShell ed eseguire questi due comandi.

```powershell
Set-Location "$env:USERPROFILE\YAAM-prova\app"
npm.cmd start
```

## 4. Provare una chat

Per esempio, installa **Codex CLI** con l’installer nativo dalla scheda **Windows** della guida OpenAI. Riapri PowerShell nello stesso account utente, verifica l’eseguibile e completa il login. [Guida ufficiale di Codex CLI](https://learn.chatgpt.com/docs/cli)

```powershell
where.exe codex.exe
codex --version
codex login
codex login status
```

Riavvia YAAM dalla nuova PowerShell. In **Impostazioni → Connettori LLM**, premi **Connetti** accanto a **OpenAI**. Nel progetto di prova crea una chat, seleziona un modello disponibile e invia «Rispondi con OK». Per provare un altro connettore, installa e autentica la sua CLI Windows. I comandi cercati da YAAM sono `claude`, `grok`, `agy` e `qwen`.

## Se un passaggio si ferma

- **PowerShell blocca npm.ps1.** Esegui `npm.cmd` come negli esempi.
- **Il motore non parte.** Dalla cartella contenente `package.json`, esegui `.\engine\.venv\Scripts\python.exe --version` e `uv pip check --python .\engine\.venv\Scripts\python.exe`. Se manca il file, riprendi dal comando `uv venv`.
- **Errore durante un download.** npm usa anche il CDN di SheetJS indicato nel lockfile. Electron scarica il runtime dalle release GitHub. Ripeti il passaggio che ha fallito quando l’indirizzo indicato nell’errore è raggiungibile.
- **Finestre Python vuote.** Per le finestre aperte da pywebview verifica la presenza del runtime Microsoft Edge WebView2 Evergreen, normalmente incluso in Windows 11. [Dipendenze di pywebview](https://pywebview.flowrl.com/guide/installation) · [Runtime WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)
