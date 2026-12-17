# Study window: every page of a document

The private study window of `YAAM_help_studying_docs` (`engine/study_docs.py`, `engine/study_docs_mcp.py`) used to show at most 200 pages: a 318-page slide deck opened as "200 pages", the window could not go past page 200 and `action=read` ingested only those. The cap came from the preparation step, which extracted the text of every page up front and bounded that work.

## Now

- **The page count is the document's.** `prepare_document` records `pdf.page_count`; nothing caps it. The window's label reads *Page N of 318*, the arrows and the keyboard reach the last page, `action=goto` accepts any page and `action=current` reports the real total.
- **Pages are produced on demand.** Opening a document draws and extracts page 1 only. Any other page is rasterized (JPEG, `pages/NNNN.jpg` with its `.gen` stamp) and extracted (`pages/NNNN.txt`, at most `MAX_PAGE_TEXT` characters) the first time the window or the chat asks for it, then served from that cache. A long document opens as fast as a short one, and a page already produced never reopens the PDF.
- **`action=read` covers every page.** It walks the pages from 1 (or from `page`, the first page to read) with the PDF opened once, returns their text and the pictures of the first `MAX_READ_IMAGES` pages of the part, and never draws pictures it does not return. One answer carries at most `MAX_TEXT_CHARS` characters of text: past that, the answer stops at a page boundary with `textTruncated: true`, `firstPage`, `lastPage`, `nextPage` and a note telling the model to call `action=read` again with `page=nextPage`. The MCP instructions and the provider hint say the same, so no page is skipped; a document within the budget comes in one part with `textTruncated: false`.
- A stale text cache of a previous document is dropped together with its pictures when another file is opened in the same session.

## Tests

`tests/test_study_docs.py`: a 230-page synthetic PDF reports 230 pages with only page 1 prepared up front, serves page 230 and page 201 on demand (drawing only the pages asked for, serving cached pages without reopening the document), clamps requests past the end; through the MCP host, `action=read` returns all 230 pages with 40 pictures and `textTruncated: false`, and with a tiny text budget comes in parts that together cover pages 1-230 without gaps; `page=229` reads the last two pages. The existing tests cover the two-page cases, document replacement and the fake window.
