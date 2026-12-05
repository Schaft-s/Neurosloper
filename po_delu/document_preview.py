"""Read-only browser previews of documents and presentations."""

from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from lxml import etree, html
import pymupdf

from formats import LIMIT, office, pdf_text_blocks, render
from pdf_ocr import MAX_SCAN_PAGES

OFFICE_TYPES = {".docx", ".pptx"}
HTML_TYPES = {".htm", ".html"}
SUPPORTED_TYPES = OFFICE_TYPES | HTML_TYPES | {".pdf"}
HTML_POLICY = (
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; "
    "font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
)
ACTIVE_ELEMENTS = {
    "applet", "base", "embed", "frame", "frameset", "iframe", "link", "math",
    "meta", "object", "script", "svg", "template",
}
REFERENCE_ATTRIBUTES = {
    "action", "background", "cite", "data", "formaction", "href", "ping",
    "poster", "src", "srcdoc", "srcset", "xlink:href",
}


@dataclass(frozen=True)
class Preview:
    data: bytes
    format: str
    pages: int = 0
    text_pages: int | None = None

    @property
    def scan_supported(self):
        return self.text_pages == 0 and 1 <= self.pages <= MAX_SCAN_PAGES

    def pdf_note(self):
        if self.text_pages is None:
            return ""
        if self.scan_supported:
            return "В PDF нет текстового слоя. Нажмите «Распознать и проверить». Результат откроется как текст."
        if self.text_pages == 0:
            return f"В PDF нет текстового слоя. Разделите скан на файлы до {MAX_SCAN_PAGES} страниц."
        if self.text_pages < self.pages:
            return f"Текстовый слой есть на {self.text_pages} из {self.pages} стр. Остальные страницы будут пропущены."
        return "Текстовый слой найден. PDF готов к проверке."


def standalone_office(data):
    """Strip external targets from the temporary rendering copy."""
    replacements = {}
    with ZipFile(BytesIO(data)) as source:
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        for entry in source.infolist():
            if not entry.filename.endswith(".rels"):
                continue
            relationships = etree.fromstring(source.read(entry), parser)
            external = [link for link in relationships if link.get("TargetMode") == "External"]
            if external:
                for link in external:
                    relationships.remove(link)
                replacements[entry.filename] = etree.tostring(relationships, encoding="UTF-8")
        if not replacements:
            return data
        output = BytesIO()
        with ZipFile(output, "w") as standalone:
            for entry in source.infolist():
                content = replacements.get(entry.filename)
                standalone.writestr(entry, content if content is not None else source.read(entry))
        return output.getvalue()


def passive_html(data):
    source = data.decode("utf-8-sig")
    document = html.document_fromstring(source or "<html></html>")
    for item in tuple(document.iter()):
        if not isinstance(item.tag, str):
            continue
        tag = item.tag.casefold()
        if tag in ACTIVE_ELEMENTS:
            item.drop_tree()
            continue
        for attr in tuple(item.attrib):
            name = attr.casefold()
            if name == "src" and tag == "img" and item.attrib[attr].casefold().startswith(
                ("data:image/png;", "data:image/jpeg;", "data:image/gif;", "data:image/webp;")
            ):
                continue
            if name.startswith("on") or name in REFERENCE_ATTRIBUTES:
                del item.attrib[attr]
        if tag in {"button", "input", "select", "textarea"}:
            item.set("disabled", "disabled")
    return html.tostring(document, encoding="utf-8", doctype="<!doctype html>")


def prepare(name, data):
    ext = Path(name).suffix.lower()
    if not data or len(data) > LIMIT:
        raise ValueError("Выберите файл размером до 10 МБ.")
    if ext not in SUPPORTED_TYPES:
        raise ValueError("Предпросмотр доступен для Word, PDF, PowerPoint и HTML.")
    if ext in HTML_TYPES:
        return Preview(passive_html(data), "html")
    if ext in OFFICE_TYPES:
        office(name, data, ext)
        data = render(standalone_office(data), ext)
    with pymupdf.open(stream=data, filetype="pdf") as pdf:
        if pdf.needs_pass:
            raise ValueError("Для предпросмотра нужен PDF без пароля.")
        if not len(pdf):
            raise ValueError("В документе нет страниц.")
        text_pages = None
        if ext == ".pdf":
            if len(pdf) > 100:
                raise ValueError("PDF содержит более 100 страниц. Разделите документ на части.")
            text_pages = sum(next(pdf_text_blocks(page), None) is not None for page in pdf)
        return Preview(data, "slides" if ext == ".pptx" else "pages", len(pdf), text_pages)


def raster_page(data, page):
    with pymupdf.open(stream=data, filetype="pdf") as pdf:
        if not 0 <= page < len(pdf):
            raise ValueError("Нет такой страницы.")
        source = pdf[page]
        scale = min(2, 1600 / max(source.rect.width, source.rect.height))
        return source.get_pixmap(matrix=pymupdf.Matrix(scale, scale)).tobytes("png")
