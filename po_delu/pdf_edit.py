"""Replace editable PDF lines without rebuilding the surrounding page."""

from dataclasses import dataclass
from pathlib import Path
import re
import shutil
import subprocess

import pymupdf as pdf


def text_blocks(page):
    return page.get_text("dict", flags=pdf.TEXTFLAGS_DICT & ~pdf.TEXT_PRESERVE_IMAGES)["blocks"]


def font_name(name):
    key = re.sub(r"[^a-z0-9]", "", name.casefold())
    return re.sub(r"(?:regular|book|psmt|mt)+$", "", key)


def installed_font(span):
    match = shutil.which("fc-match")
    if not match:
        return None
    name = span["font"]
    family = re.sub(r"(?:PS)?MT$", "", name.partition("-")[0])
    family = re.sub(r"[^\w .]", "", family)
    flags = span["flags"]
    style = ("Bold " if flags & pdf.TEXT_FONT_BOLD else "") + (
        "Italic" if flags & pdf.TEXT_FONT_ITALIC else ""
    )
    try:
        result = subprocess.run(
            [match, "--format", "%{postscriptname}\t%{file}", "--", f"{family}:style={style.strip() or 'Regular'}"],
            check=True, capture_output=True, text=True, timeout=3,
        )
        postscript, _, path = result.stdout.partition("\t")
        normal = font_name(name)
        # Liberation fonts are metrically compatible with these common Office fonts.
        equivalent = (
            normal.replace("arial", "liberationsans", 1)
            .replace("timesnewroman", "liberationserif", 1)
            .replace("couriernew", "liberationmono", 1)
        )
        if path and font_name(postscript) in {normal, equivalent} and Path(path).is_file():
            return pdf.Font(fontfile=path)
    except (OSError, subprocess.SubprocessError, RuntimeError, ValueError):
        pass
    return None


def matching_font(page, span, text, cache):
    name = span["font"]
    normal = font_name(name)
    refs = tuple(entry[0] for entry in page.get_fonts() if font_name(entry[3].split("+")[-1]) == normal)
    key = (refs, name, span["flags"])
    if key not in cache:
        candidates = []
        for ref in refs:
            _, _, _, buffer = page.parent.extract_font(ref)
            if buffer:
                try:
                    candidates.append(pdf.Font(fontbuffer=buffer))
                except (RuntimeError, ValueError):
                    continue
        if name in pdf.Base14_fontdict:
            candidates.append(pdf.Font(fontname=name))
        local = installed_font(span)
        if local:
            candidates.append(local)
        cache[key] = candidates
    return next((font for font in cache[key] if all(font.has_glyph(ord(char)) for char in text)), None)


@dataclass
class LineEdit:
    area: pdf.Rect
    erase: pdf.Rect
    text: str
    origin: pdf.Point
    size: float
    color: tuple
    opacity: float
    font: pdf.Font | None
    scale: float


def plan_edits(page, changes, cache):
    raw = text_blocks(page)
    spans = [span for block in raw for line in block.get("lines", []) for span in line["spans"]]
    links = [link["from"] for link in page.get_links()]
    if any(annotation.type[0] == pdf.PDF_ANNOT_REDACT for annotation in page.annots()):
        raise ValueError("В PDF уже есть области для удаления. Воспользуйтесь PDF с комментариями.")
    edits = []
    for block, replacement in changes:
        bounds = pdf.Rect(block["box"])
        matches = [item for item in raw if item.get("lines") and pdf.Rect(item["bbox"]) == bounds]
        label = block["label"]
        if len(matches) != 1:
            raise ValueError(f"{label}. Не удалось однозначно найти строки исходного PDF.")
        lines = matches[0]["lines"]
        source = ["".join(span["text"] for span in line["spans"]) for line in lines]
        original = block["text"].split("\n")
        updated = replacement.split("\n")
        if "\n".join(source).strip() != block["text"] or len(lines) != len(updated):
            raise ValueError(f"{label}. Замена не сохраняет исходные строки PDF.")
        for line, before, after in zip(lines, original, updated):
            text = after.rstrip()
            if before.rstrip() == text:
                continue
            if len(line["spans"]) != 1 or page.rotation or tuple(line["dir"]) != (1.0, 0.0):
                raise ValueError(f"{label}. Строка с разными стилями или поворотом требует ручной правки.")
            span = line["spans"][0]
            area = pdf.Rect(span["bbox"])
            origin = pdf.Point(span["origin"])
            size = span["size"]
            center = (area.y0 + area.y1) / 2
            erase = pdf.Rect(area.x0, center - 0.1, area.x1, center + 0.1)
            if any(erase.intersects(pdf.Rect(other["bbox"])) for other in spans if other is not span):
                raise ValueError(f"{label}. Строка пересекается с соседним текстом.")
            if any(area.intersects(link) for link in links):
                raise ValueError(f"{label}. В строке есть ссылка. Воспользуйтесь PDF с комментариями.")
            font = None
            scale = 1.0
            if text:
                font = matching_font(page, span, span["text"] + text, cache)
                if not font:
                    raise ValueError(f"{label}. Исходный шрифт или его совместимый аналог недоступен.")
                width = font.text_length(span["text"], fontsize=size)
                if not width:
                    raise ValueError(f"{label}. Не удалось измерить исходную строку.")
                scale = (area.x1 - origin.x) / width
                if abs(scale - 1) < 0.001:
                    scale = 1.0
                if (
                    origin.x + scale * font.text_length(text, fontsize=size) > area.x1 + 0.1
                    or origin.y - font.ascender * size < area.y0 - 1
                    or origin.y - font.descender * size > area.y1 + 1
                ):
                    raise ValueError(f"{label}. Замена не помещается в исходную строку PDF.")
            edits.append(LineEdit(area, erase, text, origin, size,
                                  pdf.sRGB_to_pdf(span["color"]), span.get("alpha", 255) / 255,
                                  font, scale))
    return edits


def render_edits(page, edits):
    if not edits:
        return
    occupied = {entry[4] for entry in page.get_fonts()}
    fonts = {}
    for edit in edits:
        page.add_redact_annot(edit.erase, fill=False, cross_out=False)
    page.apply_redactions(
        images=pdf.PDF_REDACT_IMAGE_NONE, graphics=pdf.PDF_REDACT_LINE_ART_NONE,
        text=pdf.PDF_REDACT_TEXT_REMOVE,
    )
    for edit in edits:
        if not edit.font:
            continue
        if edit.font not in fonts:
            name = f"PoDeluFont{len(occupied)}"
            while name in occupied:
                name += "A"
            occupied.add(name)
            insert_font(page, name, edit.font)
            fonts[edit.font] = name
        page.insert_text(
            edit.origin, edit.text, fontname=fonts[edit.font], fontsize=edit.size,
            color=edit.color, fill_opacity=edit.opacity,
            morph=(edit.origin, pdf.Matrix(edit.scale, 1)),
        )
    spans = [span for block in text_blocks(page) for line in block.get("lines", []) for span in line["spans"]]
    for edit in edits:
        # Tight lines can share a bounding-box edge. Identify the row by its baseline.
        actual = "".join(
            span["text"] for span in spans
            if abs(span["origin"][1] - edit.origin.y) < 0.2
            and edit.area.x0 - 0.2 <= span["origin"][0] < edit.area.x1
        )
        if actual.replace("\xa0", " ").strip() != edit.text.replace("\xa0", " ").strip():
            raise ValueError("Не удалось проверить текст в исходной области PDF.")


def insert_font(page, name, font):
    document = page.parent
    first_new_xref = document.xref_length()
    ref = page.insert_font(fontname=name, fontbuffer=font.buffer)
    space = font.has_glyph(0x20)
    if ref < first_new_xref or not space or space != font.has_glyph(0xA0):
        return
    # Some faces share a glyph for both spaces. Keep text with ordinary spaces searchable.
    kind, value = document.xref_get_key(ref, "ToUnicode")
    if kind == "xref":
        cmap_ref = int(value.split()[0])
        cmap = document.xref_stream(cmap_ref)
        code = f"<{space:04x}>".encode()
        old = b"\n" + code + b" <00a0>\n"
        if old in cmap:
            document.update_stream(cmap_ref, cmap.replace(old, b"\n" + code + b" <0020>\n"))


def rewrite_pdf(data, blocks, patches):
    changes = {}
    for block in blocks:
        if block["id"] in patches:
            changes.setdefault(block["page"], []).append((block, patches[block["id"]]))
    cache = {}
    with pdf.open(stream=data, filetype="pdf") as document:
        for number, selected in changes.items():
            page = document[number]
            render_edits(page, plan_edits(page, selected, cache))
        return "edited.pdf", document.tobytes(garbage=4, deflate=True)
