# Knowledge Base: importing files

The **+** at the bottom of the Knowledge Base explorer opens the *Type* dialog. Next to *Folder* and *Markdown* it now offers **Import files**, with the Icons8 iOS *import* glyph (`src/assets/icons/import.png`, from `https://img.icons8.com/ios/50/import.png`).

## What happens

- **Native picker.** *Import files* opens the operating system's file dialog (`dialog.showOpenDialog`, multiple selection) titled *Import files*, filtered to the only three supported types: **Markdown (.md)**, **PDF (.pdf)** and **M4A audio (.m4a)**.
- **Copy into `kb`.** Each chosen file is copied from its source into the `kb` folder of the project (the KB root, where the **+** creates folders and Markdown documents). The source is left untouched. A name already present in `kb` gets a numeric suffix (`Lecture (2).pdf`); nothing is ever overwritten.
- **Strict validation, twice.** The picker filters by type, and `src/main/kb-import.js` validates again before copying: any other extension, a hidden name, a name that is not portable across Windows, macOS and Linux (see `isPortableEntryName`), a stem ending with a space or a dot, or the reserved `MCP` stem is refused. Directories and unreadable sources are refused too. Refused files are named in a notice under the explorer (*Some files were not imported: …*), followed by the list of supported types; imported files simply appear in the tree.
- **Cancel** imports nothing and shows nothing.

## Imported files in the explorer

`src/main/kb-tree.js` lists Markdown documents and the imported PDF and M4A audio files (every other extension stays invisible, as before). Each disk file carries a `fileType` (`markdown`, `pdf`, `audio`, shared in `src/shared/kb-file-types.js`):

- **Icon and type column.** PDF and audio rows use the Code section's Icons8 file-type glyphs (`filetypes/pdf.png`, `filetypes/audio.png`) and show *PDF* or *Audio* in the type column; Markdown keeps its document type. The same icons appear in the chat's Knowledge Base picker and list and in the agent settings.
- **Names.** Markdown documents hide their `.md`; imported files keep their extension visible.
- **Opening.** A click on a PDF or audio row, or *Open* in its context menu, opens the file with the system application (`kb:open-file`, `shell.openPath`, confined to `kb`). *View* and *Edit* remain Markdown-only.
- **Rename, move, delete.** Rename keeps the imported file's extension (`Voice` and `Voice.m4a` both give `Voice.m4a`), refuses a name that ends with another Knowledge Base extension (`Talk.pdf` for an M4A file) and applies the portable-name rules; drag and drop between folders and deletion work as for Markdown.
- **Chat and agents.** Selecting an imported file in the chat's Knowledge Base picker grants the model that path under *Selected KB files*, like a Markdown document; a PDF can be read with the provider's own tools or the study window, an M4A recording with the audio-to-text tool.

## Tests

- `tests/kb-import.test.js`: shared file types, name validation, copy of the three types with content checks, refusal reasons (type, name, unreadable, directory, missing), numeric suffixes, partial failures, the picker's title, properties and filters, cancel.
- `tests/kb-tree.test.js`: the tree lists PDF and M4A audio with `fileType` and labels and ignores other extensions.
- `tests/kb-import.electron.cjs`: the real application (main process, preload, IPC, disk) in a hidden isolated instance with the native picker recorded and answered by the harness: the three tiles, the picker's filters, the copies on disk, the rows with icons and types, refusals and suffixes in the notice, cancel, opening with the system application, the context menu, rename and move keeping the extension, and the chat picker.
