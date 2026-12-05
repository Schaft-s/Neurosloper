"""Extract editable text from short image-only PDFs using local Tesseract."""

import re
import subprocess

import pymupdf

MAX_SCAN_PAGES = 2
MAX_PAGE_SIDE_PIXELS = 2400
PAGE_TIMEOUT_SECONDS = 12


def extract_scan(data):
    pages = []
    with pymupdf.open(stream=data, filetype="pdf") as pdf:
        if not 1 <= len(pdf) <= MAX_SCAN_PAGES:
            raise ValueError(f"Распознавание доступно для PDF до {MAX_SCAN_PAGES} страниц.")
        for page in pdf:
            scale = min(3, MAX_PAGE_SIDE_PIXELS / max(page.rect.width, page.rect.height))
            image = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csGRAY)
            try:
                result = subprocess.run(
                    ["tesseract", "stdin", "stdout", "-l", "rus+eng"],
                    input=image.tobytes("png"),
                    capture_output=True,
                    check=True,
                    timeout=PAGE_TIMEOUT_SECONDS,
                )
            except FileNotFoundError as exc:
                raise ValueError("Для распознавания сканов на сервере нужен Tesseract.") from exc
            except subprocess.TimeoutExpired as exc:
                raise ValueError(f"Распознавание страницы {page.number + 1} заняло слишком много времени.") from exc
            except subprocess.CalledProcessError as exc:
                if b"traineddata" in exc.stderr:
                    raise ValueError("Для распознавания сканов нужны языки Tesseract rus и eng.") from exc
                raise ValueError(f"Не удалось распознать страницу {page.number + 1}.") from exc

            text = result.stdout.decode("utf-8").strip()
            if not any(char.isalnum() for char in text):
                raise ValueError(f"На странице {page.number + 1} не удалось распознать текст.")
            # Join visual line wraps so the detector can match phrases spanning two lines.
            paragraphs = re.split(r"\n[ \t]*\n+", text)
            pages.append("\n\n".join(" ".join(paragraph.split()) for paragraph in paragraphs))
    return "\n\n".join(pages)
