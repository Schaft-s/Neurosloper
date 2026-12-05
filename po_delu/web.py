import asyncio
import json
import secrets
import time
from dataclasses import dataclass
from functools import lru_cache
from io import BytesIO
from pathlib import Path

import pymupdf
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, Response
from pptx import Presentation
from pydantic import BaseModel, Field

import preferences
from document_preview import (
    HTML_POLICY, SUPPORTED_TYPES, Preview, prepare as prepare_preview, raster_page,
)
from engine import analyze, finish
from formats import LIMIT, load, render
from pdf_ocr import extract_scan
from report import diagnostic_report, marked_pages, review_view
from personal_search import search as search_personal
from policy import literal_terms
from provider import digest
from workspace import document_detector, model_review_unavailable, propose

app = FastAPI(title="По делу")
ROOT = Path(__file__).parent
SHOWCASE = {
    "etiketki.md": "Передайте вечерней смене состояние заказа № 417 и порядок контрольного прогона на линии Р-4.",
    "fonoteka.html": "Объясните звукорежиссёру, как передать остаток записи, если загрузка прервалась, и когда можно закрыть карточку сеанса.",
    "korobka.pptx": "Покажите мастеру упаковки результаты первой пробы вкладыша и сформулируйте задание для второй пробы.",
}
COOKIE = "po_delu_browser"
gate = asyncio.Semaphore(2)
showcase_render_lock = asyncio.Lock()
preview_gate = asyncio.Semaphore(2)


@dataclass
class Saved:
    owner: str
    created: float
    job: dict
    data: bytes


jobs: dict[str, Saved] = {}


@dataclass
class SavedPreview:
    owner: str
    created: float
    document: Preview


previews: dict[str, SavedPreview] = {}


@app.middleware("http")
async def browser_identity(request: Request, call_next):
    credential = preferences.browser_credential(request.cookies.get(COOKIE))
    request.state.owner = preferences.browser_owner(credential)
    response = await call_next(request)
    if credential != request.cookies.get(COOKIE):
        response.set_cookie(
            COOKIE,
            credential,
            max_age=365 * 86400,
            httponly=True,
            samesite="strict",
            secure=request.url.scheme == "https",
        )
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers.setdefault("Content-Security-Policy", (
        "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    ))
    return response


def fetch_job(request, token):
    item = jobs.get(token)
    if not item or item.owner != request.state.owner or item.created < time.monotonic() - 1800:
        raise HTTPException(404, "Черновик недоступен или срок его хранения истёк.")
    return item


def save(owner, job, data):
    now = time.monotonic()
    for key in list(jobs):
        if jobs[key].created < now - 1800:
            del jobs[key]
    while len(jobs) >= 16:
        jobs.pop(next(iter(jobs)))
    token = secrets.token_urlsafe(32)
    jobs[token] = Saved(owner, now, job, data)
    return dict(job, token=token, review_view=review_view(job))


def save_preview(owner, document):
    size = len(document.data)
    capacity = 8 * LIMIT
    if size > capacity:
        raise ValueError("Предпросмотр получился слишком большим.")
    now = time.monotonic()
    for key in list(previews):
        if previews[key].created < now - 1800:
            del previews[key]
    used = sum(len(item.document.data) for item in previews.values())
    while len(previews) >= 16 or used + size > capacity:
        removed = previews.pop(next(iter(previews)))
        used -= len(removed.document.data)
    token = secrets.token_urlsafe(32)
    previews[token] = SavedPreview(owner, now, document)
    descriptor = dict(token=token, format=document.format, pages=document.pages)
    if document.text_pages is not None:
        descriptor.update(
            text_pages=document.text_pages,
            scan_supported=document.scan_supported,
            analysis_note=document.pdf_note(),
        )
    return descriptor


def fetch_preview(request, token):
    item = previews.get(token)
    if not item or item.owner != request.state.owner or item.created < time.monotonic() - 1800:
        raise HTTPException(404, "Предпросмотр недоступен. Откройте документ ещё раз.")
    return item.document


class Selection(BaseModel):
    ids: list[str] = Field(max_length=500)
    mode: str = "native"
    style: str | None = None
    length: str | None = None
    precision: str | None = None
    terms: list[str] | None = None
    share_examples: bool = False


class PersonalConsent(BaseModel):
    share_examples: bool = False


class Preference(BaseModel):
    kind: str
    before: str = Field(max_length=1000)
    after: str = Field(default="", max_length=1000)
    note: str = Field(default="", max_length=1000)


def error(exc, message):
    if isinstance(exc, UnicodeError):
        message = "Сохраните текстовый файл в UTF-8."
    elif isinstance(exc, ValueError):
        message = str(exc)
    return HTTPException(422, message)


def attachment(name, data):
    return Response(
        data,
        media_type="application/octet-stream",
        headers={"Content-Disposition": f'attachment; filename="{name}"'},
    )


@app.get("/", response_class=HTMLResponse)
async def home():
    page = (ROOT / "index.html").read_text(encoding="utf-8")
    if model_review_unavailable() is None:
        page = page.replace('data-models-available="false"', 'data-models-available="true"', 1)
    return page


def showcase_bytes(filename):
    if filename not in SHOWCASE:
        raise HTTPException(404, "Пример не найден.")
    return (ROOT / "examples" / "demo" / filename).read_bytes()


@app.get("/examples/{filename}")
async def showcase_preview(filename: str):
    data = showcase_bytes(filename)
    revision = digest(data)
    _, blocks = await asyncio.to_thread(load, filename, data)
    return {
        "name": filename,
        "brief": SHOWCASE[filename],
        "revision": revision,
        "slides": len(Presentation(BytesIO(data)).slides) if filename.endswith(".pptx") else 0,
        "blocks": [
            {k: b[k] for k in ("id", "label", "text")} for b in blocks if b.get("editorial", True)
        ],
    }


@app.get("/examples/{filename}/download")
async def showcase_download(filename: str):
    return attachment(filename, showcase_bytes(filename))


@lru_cache(maxsize=1)
def showcase_pdf(data):
    return render(data)


def page_png(pdf, page):
    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        if not 0 <= page < len(doc):
            raise ValueError("Нет такой страницы.")
        return doc[page].get_pixmap().tobytes("png")


@app.get("/examples/{filename}/slides/{page}")
async def showcase_slide(filename: str, page: int):
    if filename not in SHOWCASE or not filename.endswith(".pptx"):
        raise HTTPException(404, "Презентация не найдена.")
    try:
        async with showcase_render_lock:
            pdf = await asyncio.to_thread(showcase_pdf, showcase_bytes(filename))
        return Response(await asyncio.to_thread(page_png, pdf, page), media_type="image/png")
    except Exception as exc:
        raise error(exc, "Не удалось показать слайд.") from exc


@app.get("/editor.js")
async def editor_script():
    return Response((ROOT / "editor.js").read_bytes(), media_type="application/javascript")


@app.get("/editor.css")
async def editor_style():
    return Response((ROOT / "editor.css").read_bytes(), media_type="text/css")


@app.get("/preferences")
async def list_preferences(request: Request):
    return preferences.entries(request.state.owner)


@app.post("/preferences")
async def add_preference(request: Request, item: Preference):
    try:
        return preferences.add(request.state.owner, item.kind, item.before, item.after, item.note)
    except ValueError as e:
        raise error(e, "Не удалось сохранить запись.") from e


@app.delete("/preferences/{item_id}")
async def remove_preference(request: Request, item_id: int):
    try:
        return preferences.remove(request.state.owner, item_id)
    except KeyError:
        raise HTTPException(404, "Запись не найдена.") from None


@app.post("/review")
async def review(
    request: Request,
    text: str = Form(""),
    file: UploadFile | None = File(None),
    showcase: str = Form(""),
    showcase_revision: str = Form(""),
    format: str = Form("txt"),
    style: str = Form("voice"),
    length: str = Form("short"),
    terms: str = Form(""),
    context: str = Form(""),
    source: str = Form(""),
    precision: str = Form("minimal"),
    exact_terms: str = Form(""),
    analysis_mode: str = Form(""),
    share_document: bool = Form(False),
):
    if showcase:
        if file or text:
            raise HTTPException(422, "Выберите один источник текста.")
        data, name = showcase_bytes(showcase), showcase
        if showcase_revision and showcase_revision != digest(data):
            raise HTTPException(409, "Пример обновился. Откройте его ещё раз перед проверкой.")
        analysis_mode = analysis_mode or "local"
    elif file:
        data = await file.read(LIMIT + 1)
        name = Path(file.filename or "file").name
    else:
        if format not in {"txt", "md", "html"}:
            raise HTTPException(422, "Выберите формат текста.")
        data, name = text.encode(), "draft." + format
    try:
        async with gate:
            detector = document_detector(analysis_mode, share_document)
            literal = json.loads(exact_terms) if exact_terms else literal_terms(terms)
            if not isinstance(literal, list) or not all(isinstance(t, str) for t in literal):
                raise ValueError("Нужен список дословно защищённых выражений.")
            job = await analyze(
                name,
                data,
                style,
                length,
                literal,
                context,
                source=source,
                precision=precision,
                detector=detector,
            )
            job["document_model_consent"] = analysis_mode == "models" and share_document
        return save(request.state.owner, preferences.attach(job, request.state.owner), data)
    except Exception as e:
        raise error(e, "Не удалось разобрать файл или завершить проверку.") from e


@app.post("/personal-check/{token}")
async def personal_check(request: Request, token: str, consent: PersonalConsent):
    saved = fetch_job(request, token)
    try:
        async with gate:
            job = await search_personal(saved.job, saved.owner, consent=consent.share_examples)
        return save(saved.owner, job, saved.data)
    except Exception as e:
        raise error(e, "Не удалось проверить сходство с личными примерами.") from e


@app.post("/rewrite/{token}")
async def suggestions(request: Request, token: str, selection: Selection):
    saved = fetch_job(request, token)
    settings = dict(saved.job)
    for key in ("style", "length", "precision", "terms"):
        value = getattr(selection, key)
        if value is not None:
            settings[key] = value
    try:
        async with gate:
            job = await propose(
                settings, saved.data, selection.ids, saved.owner, selection.share_examples
            )
        return save(saved.owner, job, saved.data)
    except Exception as e:
        raise error(e, "Не удалось получить замену. Замечания сохранены.") from e


@app.post("/export/{token}")
async def download(request: Request, token: str, selection: Selection):
    saved = fetch_job(request, token)
    try:
        name, data = await asyncio.to_thread(
            finish, saved.job, saved.data, selection.ids, selection.mode
        )
    except Exception as e:
        raise error(e, "Не удалось собрать документ.") from e
    return attachment(name, data)


@app.post("/document-preview")
async def upload_preview(
    request: Request,
    file: UploadFile | None = File(None),
    showcase: str = Form(""),
    showcase_revision: str = Form(""),
):
    if showcase:
        data, name = showcase_bytes(showcase), showcase
        if showcase_revision and showcase_revision != digest(data):
            raise HTTPException(409, "Пример обновился. Откройте его ещё раз.")
    elif file:
        name = Path(file.filename or "document").name
        data = await file.read(LIMIT + 1)
    else:
        raise HTTPException(422, "Выберите документ.")
    try:
        async with preview_gate:
            document = await asyncio.to_thread(prepare_preview, name, data)
        return save_preview(request.state.owner, document)
    except Exception as exc:
        raise error(exc, "Не удалось открыть документ в исходном виде.") from exc


@app.post("/document-preview/{job_token}")
async def revised_preview(request: Request, job_token: str, selection: Selection):
    saved = fetch_job(request, job_token)
    if saved.job["ext"] not in SUPPORTED_TYPES:
        raise HTTPException(422, "Предпросмотр доступен для Word, PDF, PowerPoint и HTML.")

    def build():
        if selection.ids:
            name, data = finish(saved.job, saved.data, selection.ids)
        else:
            name, data = saved.job["name"], saved.data
        return prepare_preview(name, data)

    try:
        async with preview_gate:
            document = await asyncio.to_thread(build)
        return save_preview(request.state.owner, document)
    except Exception as exc:
        raise error(exc, "Не удалось открыть документ в исходном виде.") from exc


@app.post("/document-preview/{token}/ocr")
async def recognize_scan(request: Request, token: str):
    document = fetch_preview(request, token)
    if not document.scan_supported:
        raise HTTPException(422, "Выберите PDF-скан на одну или две страницы.")
    try:
        async with preview_gate:
            text = await asyncio.to_thread(extract_scan, document.data)
    except Exception as exc:
        raise error(exc, "Не удалось распознать текст скана.") from exc
    return {"text": text}


@app.get("/document-preview/{token}/pages/{page}")
async def reviewed_page(request: Request, token: str, page: int):
    document = fetch_preview(request, token)
    if not 0 <= page < document.pages:
        raise HTTPException(404, "Страница не найдена.")
    async with preview_gate:
        png = await asyncio.to_thread(raster_page, document.data, page)
    return Response(png, media_type="image/png")


@app.get("/document-preview/{token}/html")
async def reviewed_html(request: Request, token: str):
    document = fetch_preview(request, token)
    if document.format != "html":
        raise HTTPException(404, "HTML-предпросмотр не найден.")
    return HTMLResponse(document.data, headers={"Content-Security-Policy": HTML_POLICY})


@app.post("/preview/{token}/{page}")
async def preview(request: Request, token: str, page: int, selection: Selection):
    saved = fetch_job(request, token)
    if saved.job["ext"] not in {".pptx", ".pdf"}:
        raise HTTPException(422, "Предпросмотр доступен для PDF и PPTX.")

    def image():
        name, data = finish(saved.job, saved.data, selection.ids)
        if name.endswith(".pptx"):
            data = render(data)
        return page_png(data, page)

    try:
        return Response(await asyncio.to_thread(image), media_type="image/png")
    except Exception as e:
        raise error(e, "Не удалось показать страницу.") from e


@app.get("/report/{token}/{kind}")
async def report(request: Request, token: str, kind: str):
    saved = fetch_job(request, token)
    try:
        if kind == "docx":
            name, data = await asyncio.to_thread(diagnostic_report, saved.job)
        elif kind == "pdf":
            name, data = await asyncio.to_thread(marked_pages, saved.job, saved.data)
        else:
            raise ValueError("Неизвестный формат отчёта.")
    except Exception as e:
        raise error(e, "Не удалось собрать отчёт.") from e
    return attachment(name, data)
