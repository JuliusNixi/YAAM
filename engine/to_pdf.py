import os
import shutil
import subprocess
import tempfile
from pathlib import Path

_IMAGE = {
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
    ".tif",
    ".tiff",
    ".ico",
    ".ppm",
    ".pgm",
    ".pbm",
}
_TEXT = {
    ".txt",
    ".md",
    ".markdown",
    ".csv",
    ".tsv",
    ".json",
    ".xml",
    ".html",
    ".htm",
    ".log",
    ".ini",
    ".cfg",
    ".yaml",
    ".yml",
    ".toml",
    ".rtf",
    ".css",
    ".js",
    ".py",
    ".c",
    ".h",
    ".cpp",
    ".rs",
    ".go",
    ".java",
    ".sh",
}
_A4 = (595.0, 842.0)
_MARGIN = 48.0


def convert_to_pdf(source, dest, visual=False):
    src = _resolve_source(source)
    dst = _resolve_dest(dest, src)
    dst.parent.mkdir(parents=True, exist_ok=True)
    errors = []
    suffix = src.suffix.lower()
    office = suffix in {".docx", ".doc", ".pptx", ".ppt", ".xlsx", ".xlsm", ".xls", ".odt", ".odp", ".ods"}
    steps = []
    if suffix == ".pdf":
        steps.append(("copy", _copy_pdf))
    steps.append(("mupdf", _from_mupdf))
    if suffix in _IMAGE:
        steps.append(("image", _from_image))
    # Visual study/preview prefers LibreOffice so slides and layouts keep images.
    if visual and office:
        steps.append(("libreoffice", _from_libreoffice))
    if suffix in {".docx", ".doc"}:
        steps.append(("docx", _from_docx))
    if suffix in {".pptx", ".ppt"}:
        steps.append(("pptx", _from_pptx))
    if suffix in {".xlsx", ".xlsm", ".xls"}:
        steps.append(("xlsx", _from_xlsx))
    if suffix in _TEXT or suffix == "":
        steps.append(("text", _from_text))
    steps.append(("libreoffice", _from_libreoffice))
    seen = set()
    for name, fn in steps:
        if name in seen:
            continue
        seen.add(name)
        try:
            fn(src, dst)
            if dst.is_file() and dst.stat().st_size:
                return dst
        except Exception as error:
            errors.append(f"{name}: {error}")
            try:
                dst.unlink(missing_ok=True)
            except OSError:
                pass
    detail = "; ".join(errors[-3:]) if errors else "unsupported type"
    raise RuntimeError(
        f"Could not convert {src.name} to PDF ({detail}). "
        "Install pymupdf, pillow, python-docx, python-pptx, openpyxl, "
        "or LibreOffice for office documents."
    )


def _resolve_source(raw):
    text = str(raw or "").strip()
    if not text:
        raise ValueError("No input file configured.")
    if "{{" in text:
        raise ValueError("Could not read the input file.")
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    try:
        path = path.resolve()
    except OSError as error:
        raise OSError("Could not read the input file.") from error
    if not path.is_file():
        raise FileNotFoundError(f"File not found: {path}")
    return path


def _resolve_dest(raw, source):
    text = str(raw or "").strip()
    if not text:
        raise ValueError("No output path configured.")
    if "{{" in text:
        raise ValueError("Could not write the PDF.")
    path = Path(text).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    as_dir = path.is_dir() or text.endswith(("/", "\\"))
    if as_dir:
        path = path / f"{source.stem}.pdf"
    elif path.suffix.lower() != ".pdf":
        path = path.with_suffix(".pdf")
    try:
        return path.resolve()
    except OSError as error:
        raise OSError("Could not write the PDF.") from error


def _copy_pdf(src, dst):
    if src.resolve() == dst.resolve():
        return
    shutil.copyfile(src, dst)


def _from_mupdf(src, dst):
    try:
        import pymupdf as fitz
    except ImportError:
        try:
            import fitz
        except ImportError as error:
            raise RuntimeError(
                "Python package pymupdf is required. Install with: pip install pymupdf"
            ) from error
    doc = fitz.open(src)
    try:
        if doc.page_count < 1 and src.suffix.lower() not in _IMAGE:
            raise RuntimeError("Empty document.")
        if doc.is_pdf:
            doc.save(dst, garbage=4, deflate=True)
            return
        data = doc.convert_to_pdf()
    finally:
        doc.close()
    out = fitz.open("pdf", data)
    try:
        out.save(dst, garbage=4, deflate=True)
    finally:
        out.close()


def _from_image(src, dst):
    try:
        from PIL import Image
    except ImportError as error:
        raise RuntimeError(
            "Python package pillow is required. Install with: pip install pillow"
        ) from error
    image = Image.open(src)
    frames = []
    try:
        index = 0
        while True:
            frame = image.convert("RGB")
            frames.append(frame)
            index += 1
            image.seek(index)
    except EOFError:
        pass
    if not frames:
        raise RuntimeError("Could not read the image.")
    first, rest = frames[0], frames[1:]
    first.save(dst, "PDF", save_all=bool(rest), append_images=rest)


def _from_text(src, dst):
    try:
        raw = src.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        raw = src.read_text(encoding="utf-8", errors="replace")
    if src.suffix.lower() in {".html", ".htm"}:
        raw = _strip_html(raw)
    _write_text_pdf(raw, dst, title=src.name)


def _strip_html(text):
    import re

    out = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
    out = re.sub(r"(?i)<br\s*/?>", "\n", out)
    out = re.sub(r"(?i)</p>", "\n\n", out)
    out = re.sub(r"(?s)<[^>]+>", " ", out)
    out = out.replace("&nbsp;", " ").replace("&amp;", "&")
    out = out.replace("&lt;", "<").replace("&gt;", ">")
    return out


def _from_docx(src, dst):
    try:
        from docx import Document
    except ImportError as error:
        raise RuntimeError(
            "Python package python-docx is required. Install with: pip install python-docx"
        ) from error
    document = Document(str(src))
    lines = []
    for paragraph in document.paragraphs:
        lines.append(paragraph.text)
    for table in document.tables:
        lines.append("")
        for row in table.rows:
            cells = [cell.text.replace("\n", " ").strip() for cell in row.cells]
            lines.append(" | ".join(cells))
        lines.append("")
    _write_text_pdf("\n".join(lines), dst, title=src.name)


def _from_pptx(src, dst):
    try:
        from pptx import Presentation
        from pptx.enum.shapes import MSO_SHAPE_TYPE
    except ImportError as error:
        raise RuntimeError(
            "Python package python-pptx is required. Install with: pip install python-pptx"
        ) from error
    deck = Presentation(str(src))
    blocks = []
    for index, slide in enumerate(deck.slides, start=1):
        blocks.append(f"Slide {index}")
        for shape in slide.shapes:
            if shape.has_text_frame:
                text = shape.text_frame.text.strip()
                if text:
                    blocks.append(text)
            elif shape.shape_type == MSO_SHAPE_TYPE.TABLE:
                table = shape.table
                for row in table.rows:
                    cells = [cell.text.replace("\n", " ").strip() for cell in row.cells]
                    blocks.append(" | ".join(cells))
        blocks.append("")
    _write_text_pdf("\n".join(blocks), dst, title=src.name)


def _from_xlsx(src, dst):
    try:
        from openpyxl import load_workbook
    except ImportError as error:
        raise RuntimeError(
            "Python package openpyxl is required. Install with: pip install openpyxl"
        ) from error
    book = load_workbook(str(src), data_only=True, read_only=True)
    blocks = []
    try:
        for sheet in book.worksheets:
            blocks.append(sheet.title)
            for row in sheet.iter_rows(values_only=True):
                cells = ["" if cell is None else str(cell) for cell in row]
                if any(cell.strip() for cell in cells):
                    blocks.append(" | ".join(cells))
            blocks.append("")
    finally:
        book.close()
    _write_text_pdf("\n".join(blocks), dst, title=src.name)


def _write_text_pdf(text, dst, title=""):
    try:
        import pymupdf as fitz
    except ImportError:
        try:
            import fitz
        except ImportError as error:
            raise RuntimeError(
                "Python package pymupdf is required. Install with: pip install pymupdf"
            ) from error
    body = text if isinstance(text, str) else ""
    if not body.strip():
        body = " "
    fontsize = 10.5
    line_h = fontsize * 1.35
    width, height = _A4
    usable = width - 2 * _MARGIN
    bottom = height - _MARGIN

    def wrap(paragraph):
        if not paragraph:
            return [""]
        lines = []
        current = ""
        for word in paragraph.split(" "):
            trial = word if not current else f"{current} {word}"
            if fitz.get_text_length(trial, fontname="helv", fontsize=fontsize) <= usable:
                current = trial
                continue
            if current:
                lines.append(current)
            if fitz.get_text_length(word, fontname="helv", fontsize=fontsize) <= usable:
                current = word
                continue
            chunk = ""
            for char in word:
                next_chunk = chunk + char
                if fitz.get_text_length(next_chunk, fontname="helv", fontsize=fontsize) <= usable:
                    chunk = next_chunk
                else:
                    if chunk:
                        lines.append(chunk)
                    chunk = char
            current = chunk
        if current:
            lines.append(current)
        return lines or [""]

    rows = []
    for paragraph in body.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        rows.extend(wrap(paragraph))
    doc = fitz.open()
    page = None
    y = 0.0
    for line in rows:
        if page is None or y + line_h > bottom:
            if doc.page_count >= 200:
                break
            page = doc.new_page(width=width, height=height)
            y = _MARGIN + fontsize
        page.insert_text((_MARGIN, y), line, fontsize=fontsize, fontname="helv")
        y += line_h
    if doc.page_count < 1:
        doc.new_page(width=width, height=height)
    if title:
        doc.set_metadata({"title": str(title)})
    doc.save(dst)
    doc.close()


def _libreoffice_bin():
    env = os.environ.get("LIBREOFFICE") or os.environ.get("SOFFICE")
    if env and Path(env).is_file():
        return env
    names = ["soffice", "libreoffice"]
    if os.name == "nt":
        names = ["soffice.exe", "soffice"]
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    mac = Path("/Applications/LibreOffice.app/Contents/MacOS/soffice")
    if mac.is_file():
        return str(mac)
    if os.name == "nt":
        for item in (
            Path(os.environ.get("PROGRAMFILES", r"C:\Program Files"))
            / "LibreOffice"
            / "program"
            / "soffice.exe",
            Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)"))
            / "LibreOffice"
            / "program"
            / "soffice.exe",
        ):
            if item.is_file():
                return str(item)
    return None


def _from_libreoffice(src, dst):
    binary = _libreoffice_bin()
    if not binary:
        raise RuntimeError("LibreOffice is not installed.")
    with tempfile.TemporaryDirectory(prefix="YAAM-pdf-") as folder:
        result = subprocess.run(
            [
                binary,
                "--headless",
                "--norestore",
                "--convert-to",
                "pdf",
                "--outdir",
                folder,
                str(src),
            ],
            capture_output=True,
            timeout=180,
        )
        if result.returncode != 0:
            err = (result.stderr or result.stdout or b"").decode("utf-8", "replace").strip()
            raise RuntimeError(err or "LibreOffice conversion failed.")
        produced = list(Path(folder).glob("*.pdf"))
        if not produced:
            raise RuntimeError("LibreOffice did not write a PDF.")
        shutil.copyfile(produced[0], dst)
