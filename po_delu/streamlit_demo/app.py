"""Demonstrate the shared editor on Streamlit Community Cloud."""
import asyncio
from html import escape
from pathlib import Path
import sys
from zipfile import BadZipFile

from lxml.etree import LxmlError
import streamlit as st

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from engine import DEMO, analyze, finish, rewrite
from html_format import replacements
from provider import digest

EXAMPLES = {
    "Передача смены · Markdown": "etiketki.md",
    "Памятка звукорежиссёру · HTML": "fonoteka.html",
    "Проба упаковки · PowerPoint": "korobka.pptx",
}

STYLES = {
    "Сохранить голос автора": "voice",
    "Жёстко и прямо": "direct",
    "Юридически формально": "formal",
    "По-дружески и мягко": "friendly",
}
LENGTHS = {
    "По формату": None,
    "Не увеличивать": "short",
    "В пределах ±10%": "near",
    "Вписать в рамку слайда": "fit",
    "Без ограничения": "free",
}

STYLESHEET = """
<style>
.stApp .block-container { max-width: 71rem; padding-top: 2rem; }
.editor-document { max-height: 24rem; overflow: auto; }
.editor-text { white-space: pre-wrap; overflow-wrap: anywhere; margin: .35rem 0 .75rem; }
.editor-text mark { background: #ffe28a; color: #242135; border-radius: .2rem; }
.editor-text mark.accepted { background: #ceedd9; color: #192b25; }
.editor-comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .75rem; }
.editor-version { padding: .9rem; border-radius: .7rem; background: #fcfaf4; color: #242135; }
.editor-proposal { background: #f1f8f4; }
.editor-version .editor-text { margin-bottom: 0; }
@media (max-width: 575px) { .editor-comparison { grid-template-columns: 1fr; } }
</style>
"""


def marked_text(text, anchors):
    ranges = []
    for row in sorted(anchors, key=lambda item: item["start"]):
        start, end = row["start"], row["end"]
        if not 0 <= start < end <= len(text) or text[start:end] != row["quote"]:
            continue
        if ranges and start < ranges[-1][1]:
            ranges[-1] = (ranges[-1][0], max(end, ranges[-1][1]))
        else:
            ranges.append((start, end))
    result = []
    cursor = 0
    for start, end in ranges:
        result.extend((escape(text[cursor:start]), f"<mark>{escape(text[start:end])}</mark>"))
        cursor = end
    result.append(escape(text[cursor:]))
    return "".join(result)


def applied_text(before, after, intervals):
    try:
        spans = replacements(before, after, intervals)
    except ValueError:
        spans = replacements(before, after, [])
    pieces = []
    cursor = 0
    for start, end, text in spans:
        pieces.append(escape(before[cursor:start]))
        if before[start:end] == text:
            pieces.append(escape(text))
        elif text:
            pieces.append(f'<mark class="accepted">{escape(text)}</mark>')
        cursor = end
    pieces.append(escape(before[cursor:]))
    return "".join(pieces)


def show_document(pane, blocks, anchors, proposal=None, accepted=()):
    changes = {} if proposal is None else {
        change["id"]: change["after"] for change in proposal["changes"] if change["id"] in accepted
    }
    with pane.container(border=True):
        st.markdown("**Текст с принятыми правками**" if changes else "**Исходный текст**")
        paragraphs = []
        for block_id, block in blocks.items():
            text = block["text"]
            if block_id in changes:
                text = applied_text(text, changes[block_id], proposal["selected_spans"].get(block_id, []))
            else:
                text = marked_text(text, [] if changes else anchors.get(block_id, []))
            paragraphs.append(f'<p class="editor-text">{escape(block.get("prefix", ""))}{text}</p>')
        st.html('<div class="editor-document" tabindex="0">' + "".join(paragraphs) + "</div>")


def clear_proposal():
    st.session_state.pop("proposal", None)
    st.session_state.pop("accepted", None)


st.set_page_config(page_title="По делу · Проверка текста", layout="wide")
st.html(STYLESHEET)
st.title("По делу")
st.caption("Загрузите демонстрационный документ или вставьте текст. Проверка выполняется по локальным правилам на сервере.")

draft, settings = st.columns([2, 1], gap="large")
with draft:
    mode = st.radio("Черновик", ["Ввести текст", "Загрузить файл", "Примеры файлов"], horizontal=True)
    if mode == "Ввести текст":
        st.button("Вставить пример", on_click=lambda: st.session_state.update(draft=DEMO))
        content = st.text_area("Текст черновика", key="draft", height=185)
        name, data = "draft.txt", content.encode()
    elif mode == "Загрузить файл":
        upload = st.file_uploader(
            "Файл до 10 МБ", type=["txt", "md", "html", "htm", "docx", "pptx", "pdf"],
            max_upload_size=10,
        )
        name, data = (upload.name, upload.getvalue()) if upload else ("", b"")
    else:
        choice = st.selectbox("Документ", list(EXAMPLES))
        name = EXAMPLES[choice]
        data = (ROOT / "examples" / "demo" / name).read_bytes()

with settings:
    st.subheader("Настройки")
    context = st.text_area("Для кого и зачем", max_chars=4000)
    with st.expander("Параметры замены"):
        style = STYLES[st.selectbox("Регистр", list(STYLES))]
        length = LENGTHS[st.selectbox("Длина блока", list(LENGTHS))]
        length = length or ("fit" if name.lower().endswith(".pptx") else "short")
        precision = "minimal" if st.radio(
            "Допуск правки", ["Только выбранные цитаты", "Весь выбранный блок"]
        ) == "Только выбранные цитаты" else "free"
        terms = tuple(filter(None, (line.strip() for line in st.text_area("Сохранить дословно").splitlines())))
    options = dict(style=style, length=length, precision=precision, terms=terms)

state = st.session_state
input_id = (name, digest(data), context)
if state.get("input_id") != input_id:
    clear_proposal()
    state.pop("job", None)
    state.input_id = input_id
if "proposal" in state and state.get("proposal_options") != options:
    clear_proposal()

if draft.button("Найти шаблонные формулировки", type="primary", disabled=not data):
    clear_proposal()
    state.pop("job", None)
    state.review_number = state.get("review_number", 0) + 1
    try:
        with st.spinner("Читаем текст и ищем шаблонные обороты…"):
            state.job = asyncio.run(analyze(name, data, context=context, detector="offline", **options))
    except (ValueError, OSError, RuntimeError, BadZipFile, KeyError, LxmlError):
        st.error("Не удалось прочитать файл. Проверьте его формат и текстовый слой PDF.")

if "job" not in state:
    st.stop()

job = state.job
blocks = {block["id"]: block for block in job["blocks"]}
flags = [finding for finding in job["findings"] if finding["decision"] == "flag"]
anchors = {}
for finding in flags:
    anchors.setdefault(finding["block_id"], []).append(finding)

st.subheader("Замечания")
document_pane = st.empty()
show_document(document_pane, blocks, anchors)

if not flags:
    st.info("Локальные правила не нашли подтверждённых замечаний.")
selected = []
for finding in flags:
    block = blocks[finding["block_id"]]
    with st.container(border=True):
        st.caption(block["label"])
        st.text(finding["effect"])
        if block["edit"]:
            if st.checkbox(
                "Предложить правку для этой фразы",
                key=f"finding-{state.review_number}-{finding['id']}",
            ):
                selected.append(finding["id"])
        else:
            st.caption("Этот фрагмент доступен для диагностики.")

uncertain = [finding for finding in job["verdicts"] if finding["decision"] == "uncertain"]
if uncertain:
    with st.expander(f"Спорные фрагменты ({len(uncertain)})"):
        for finding in uncertain:
            st.text(f"{finding['quote']} · {finding['effect']}")

if st.button("Предложить замены для выбранных", disabled=not selected):
    clear_proposal()
    state.proposal_number = state.get("proposal_number", 0) + 1
    try:
        with st.spinner("Подбираем допустимые замены…"):
            state.proposal = asyncio.run(rewrite(dict(job, **options), data, selected))
        state.proposal_options = options
        state.proposal_selection = tuple(selected)
    except (ValueError, OSError) as error:
        st.error(str(error))

if "proposal" not in state:
    st.stop()

proposal = state.proposal
st.subheader("Предлагаемые замены")
for refusal in proposal["refusals"]:
    st.warning(refusal["reason"])
if not proposal["changes"]:
    st.info("Подходящей замены нет.")
    st.stop()

chosen = []
for change in proposal["changes"]:
    block = blocks[change["id"]]
    selected_anchors = [
        finding for finding in anchors.get(block["id"], [])
        if finding["id"] in state.proposal_selection
    ]
    before = marked_text(block["text"], selected_anchors)
    after = escape(change["after"] or "(удалить фрагмент)")
    with st.container(border=True):
        st.caption(block["label"])
        st.html(
            '<div class="editor-comparison">'
            f'<div class="editor-version"><strong>Было</strong><p class="editor-text">{before}</p></div>'
            f'<div class="editor-version editor-proposal"><strong>Предложение</strong><p class="editor-text">{after}</p></div>'
            '</div>'
        )
        st.text(change["reason"])
        if st.checkbox("Выбрать эту правку", key=f"change-{state.proposal_number}-{change['id']}"):
            chosen.append(change["id"])

if state.get("accepted") != tuple(chosen):
    state.pop("accepted", None)
if st.button("Принять правки", type="primary", disabled=not chosen):
    state.accepted = tuple(chosen)

if "accepted" in state:
    st.success("Правки приняты. Можно скачать копию.")
    export_modes = {"Файл с выбранными правками": "native", "Чистый текст": "text"}
    if proposal["ext"] == ".pdf":
        export_modes["PDF с комментариями"] = "annotate"
    export_mode = export_modes[st.selectbox("Что скачать", list(export_modes))]
    try:
        out_name, out_data = finish(proposal, data, list(state.accepted), export_mode)
    except (ValueError, OSError) as error:
        st.warning(str(error))
    else:
        show_document(document_pane, blocks, anchors, proposal, state.accepted)
        st.download_button("Скачать копию", out_data, file_name=out_name, on_click="ignore")
