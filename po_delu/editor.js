"use strict";
const $ = selector => document.querySelector(selector);
const form = $("#form"), fields = form.elements, result = $("#result"), statusBox = $("#status");
const reviewStatus = $("#review-status");
const draftReview = $("#draft-review"), reviewActions = $("#review-actions");
const reviewNav = $("#review-nav"), reviewPosition = $("#review-position");
const documentView = $("#document-view"), documentSurface = $("#document-surface");
const documentPages = $("#document-pages"), previewStatus = $("#document-preview-status");
const pdfTextStatus = $("#pdf-text-status"), reviewLabel = $("#review-label");
const draftExamples = [
  {
    format:"txt",
    text:"В рамках мероприятия будет осуществляться проведение демонстрации станка.",
  },
  {
    format:"txt",
    text:"В связи с тем обстоятельством, что актовый зал занят, встречу перенесли в кабинет 204. Она начнётся в 15:30. В течение периода времени, указанного в приглашении, на входе будет дежурить администратор. Если вам нужен пропуск, напишите организатору заранее.",
  },
  {
    format:"txt",
    text:`По причине того обстоятельства, что поставщик перенёс доставку, мастерская начнёт принимать заказы в четверг. Тем, кто уже записался, мы предложим новое время по телефону.

На протяжении всего периода времени, указанного в графике, на звонки будет отвечать диспетчер. Записаться также можно через форму на сайте.`,
  },
  {
    format:"txt",
    text:`В субботу библиотека откроет читальный зал после ремонта. В связи с тем обстоятельством, что основная лестница ещё закрыта, на второй этаж можно подняться на лифте.

В течение периода времени, указанного в расписании, в зале будет работать консультант. Он поможет найти книги и оформить читательский билет.

По причине того обстоятельства, что в понедельник пройдёт инвентаризация, зал закроется в 17:00. Со вторника библиотека вернётся к обычному расписанию.`,
  },
  {
    format:"md",
    text:`# Выдача книг на фестивале

На стойке регистрации можно забрать книги, заказанные заранее.

## Как получить заказ

- Назовите фамилию и покажите электронный билет.
- В течение периода времени, указанного в билете, заказ будет ждать на стойке.
- По причине того обстоятельства, что на площадке нет гардероба, оставьте крупные сумки дома.

**Важно:** книги выдают до 18:00.`,
  },
];
let remainingExamples = [], lastExample;
let mode = "text", revision = 0, active = null, diagnosis = null;
let inlineEdits = [], approval = null, approvalRevision = 0;
let reviewTargets = [], reviewCursor = -1;
let exampleRequest = 0, openedExample = null, ownSettings = null, reviewTimer = null;
let originalPreview = null, editedPreview = null, shownPreview = null;
let showLayout = true, documentPage = 0, previewRevision = 0;

function el(tag, value = "", cls = "") {
  const node = document.createElement(tag);
  node.textContent = value;
  if (cls) node.className = cls;
  return node;
}
function button(label, action, cls = "") {
  const node = el("button", label, cls);
  node.type = "button";
  node.onclick = async () => {
    const jobAtClick = active;
    node.disabled = true;
    try { await action(); } catch (e) {
      if (active === jobAtClick) statusBox.textContent = e.message;
    } finally { node.disabled = false; }
  };
  return node;
}
async function send(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw Error(typeof body.detail === "string" ? body.detail : "Запрос не удалось выполнить.");
  }
  return response;
}
function jsonRequest(url, body) {
  return send(url, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)});
}
function download(blob, name) {
  const url = URL.createObjectURL(blob), a = el("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function reset() {
  revision++;
  approvalRevision++;
  active = null;
  diagnosis = null;
  approval = null;
  inlineEdits = [];
  clearInterval(reviewTimer);
  $("#review").disabled = false;
  draftReview.replaceChildren();
  draftReview.hidden = reviewActions.hidden = true;
  reviewTargets = [];
  reviewCursor = -1;
  $("#review-key").hidden = true;
  $("#draft-state").hidden = true;
  reviewActions.replaceChildren();
  $("#text-pane").hidden = mode !== "text";
  $("#edit-draft").hidden = true;
  result.replaceChildren();
  statusBox.textContent = "";
  reviewStatus.textContent = "";
  syncDocumentView();
}
function selectMode(next) {
  reset();
  exampleRequest++;
  if (mode !== "showcase" && next === "showcase") {
    ownSettings = Object.fromEntries(["context","source","terms","length"].map(name => [name, fields.namedItem(name).value]));
    for (const name of ["context","source","terms"]) fields.namedItem(name).value = "";
    fields.namedItem("length").value = "short";
    openedExample = null;
    for (const option of $("#showcase-choice").children) option.setAttribute("aria-pressed", "false");
    $("#showcase-preview").hidden = true;
    $("#showcase-status").textContent = "";
  } else if (mode === "showcase" && next !== "showcase" && ownSettings) {
    for (const [name, value] of Object.entries(ownSettings)) fields.namedItem(name).value = value;
    ownSettings = null;
  }
  fields.share_document.checked = false;
  fields.share_examples.checked = false;
  fields.analysis_mode.value = "local";
  updateConsent();
  mode = next;
  $("#example").hidden = mode !== "text";
  for (const id of ["text","file","showcase"]) {
    $("#" + id + "-pane").hidden = mode !== id;
    $("#tab-" + id).setAttribute("aria-pressed", String(mode === id));
  }
  syncDocumentView();
}
function count() {
  const n = Array.from(fields.text.value).length;
  $("#count").textContent = n.toLocaleString("ru") + " " + ({one:"символ",few:"символа",many:"символов",other:"символа"})[new Intl.PluralRules("ru").select(n)];
}
function selection(kind, id, title, allowed) {
  const label = el("label", "", "check"), input = el("input");
  input.type = "checkbox";
  input.className = kind;
  input.value = id;
  input.disabled = !allowed;
  label.append(input, document.createTextNode(title));
  return label;
}
function markedText(container, text, anchors) {
  const chars = Array.from(text);
  const ranges = [];
  for (const anchor of [...anchors].sort((a, b) => a.start - b.start)) {
    const {start, end, quote} = anchor;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
        end > chars.length || start >= end || chars.slice(start, end).join("") !== quote) continue;
    const previous = ranges.at(-1);
    if (previous && start < previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({start, end});
  }
  let cursor = 0;
  for (const {start, end} of ranges) {
    container.append(chars.slice(cursor, start).join(""), el("mark", chars.slice(start, end).join("")));
    cursor = end;
  }
  container.append(chars.slice(cursor).join(""));
}
function findingDetails(job, f, personal, reviewCase, notes) {
  const b = job.blocks[Number(f.block_id)], card = el("details", "", "finding-note");
  const summary = el("summary");
  const caption = el("span", "", "finding-caption");
  caption.append(el("small", b.label, "location"), el("span", "«" + f.quote + "»"));
  summary.append(caption);
  card.append(summary);
  if (personal) {
    card.append(el("strong", f.kind === "exception" ? "Оставлять эту фразу" : f.kind === "variant" ? "Похоже на личный пример: "+f.before+" → "+f.after : "Предпочитаю: " + f.after));
    if (f.rationale) card.append(el("p", f.rationale));
    if (f.note) card.append(el("p", f.note));
  } else {
    card.append(el("h3", "Почему отмечено", "note-label"));
    card.append(el("strong", f.pattern));
    if (f.effect && f.effect !== f.pattern) card.append(el("p", f.effect));
    if (reviewCase?.question) card.append(el("p", reviewCase.question));
    if (f.normal || reviewCase?.priority_reason || reviewCase?.note || reviewCase?.arbitration) {
      const reasons = el("details");
      reasons.append(el("summary", "Контекст и решение проверки"));
      for (const line of [f.normal, reviewCase?.priority_reason, reviewCase?.note, reviewCase?.arbitration]) {
        if (line) reasons.append(el("p", line));
      }
      card.append(reasons);
    }
    if (reviewCase?.material) {
      const material = el("details");
      material.append(el("summary", "Материал для проверяющих"));
      if (reviewCase.scope) material.append(el("p", reviewCase.scope, "hint"));
      for (const [title, claim, evidence] of reviewCase.material) {
        const row = el("div", "", "ballot");
        row.append(el("strong", title), el("p", claim), el("small", evidence)); material.append(row);
      }
      card.append(material);
    }
    if (reviewCase?.votes.length) {
      const details = el("details");
      details.append(el("summary","Голоса проверяющих (" + reviewCase.votes.length + ")"));
      for (const vote of reviewCase.votes) {
        const ballot = el("div", "", "ballot"), reasons = el("dl");
        ballot.append(el("strong", vote.title));
        for (const [label, value] of vote.reasons) reasons.append(el("dt", label), el("dd", value));
        ballot.append(reasons);
        details.append(ballot);
      }
      card.append(details);
    }
  }
  const edit = notes.edits.get(f.id);
  const change = notes.changes.get(f.block_id);
  const refusal = notes.refusals.get(f.block_id);
  if (edit) {
    const proposal = el("div", "", "proposal-note");
    proposal.append(el("h3", "О предложенной замене", "note-label"),
      el("p", edit.after || "Удалить выделенный фрагмент", "note-replacement"));
    if (change?.reason) proposal.append(el("p", change.reason));
    if (change?.verification?.reason) proposal.append(el("p", change.verification.reason, "hint"));
    card.append(proposal);
  } else if (refusal && (reviewCase?.group === "flag" || (personal && f.kind !== "exception")) && b.edit) {
    const proposal = el("div", "", "proposal-note refused");
    proposal.append(el("h3", "О предложенной замене", "note-label"), el("p", refusal.reason));
    card.append(proposal);
  }
  if (!b.edit) card.append(el("p", "Доступно только для диагностики.", "hint"));
  return card;
}
function reports(job) {
  const bar = el("div", "", "actions");
  const kinds = [["docx", "Скачать отчёт DOCX"]];
  if ([".pdf", ".pptx"].includes(job.ext)) kinds.push(["pdf","Замечания на страницах PDF"]);
  for (const [kind, title] of kinds) {
    const a = el("a", title);
    a.href = "/report/" + job.token + "/" + kind;
    a.download = "findings." + kind;
    bar.append(a);
  }
  bar.append(button("Отчёт JSON", () => {
    const {token, blocks, trace, source, terms, preference_examples, personal_matches, ...diagnosis} = job;
    const data = {file:job.name, revision:job.revision_hash, backend:job.backend, seen:job.seen, total:job.total,
      editorial_total:job.editorial_total, coverage:job.coverage, coverage_summary:job.coverage_summary, errors:job.errors,
      consensus:diagnosis.consensus, findings:job.findings.map(f => ({...f, location:blocks[Number(f.block_id)].label})),
      verdicts:job.verdicts, stages:job.stages, refusals:job.refusals};
    download(new Blob([JSON.stringify(data,null,2)], {type:"application/json"}), "findings.json");
  }));
  return bar;
}
async function exportDocument({job, ids}, mode, stillSelected) {
  const response = await jsonRequest("/export/" + job.token, {ids, mode});
  const name = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1];
  const blob = await response.blob();
  if (!stillSelected()) return false;
  download(blob, name || "edited" + job.ext);
  return true;
}
function documentRequest() {
  const file = mode === "file" ? fields.file.files[0] : null;
  const example = mode === "showcase" ? openedExample : null;
  const job = mode === "text" && active ? diagnosis || active : null;
  const source = file || example || job;
  if (!source || !/\.(docx|pdf|pptx|html?)$/i.test(source.name)) return null;
  if (job) return {key:job, load:() => jsonRequest("/document-preview/" + job.token, {ids:[]})};
  return {
    key:source,
    pdf:/\.pdf$/i.test(source.name),
    load:() => {
      const payload = new FormData();
      if (file) payload.set("file", file);
      else {
        payload.set("showcase", example.name);
        payload.set("showcase_revision", example.revision);
      }
      return send("/document-preview", {method:"POST", body:payload});
    }
  };
}
function syncDocumentView() {
  const source = documentRequest();
  if (source?.key !== originalPreview?.key) {
    originalPreview = source;
    pdfTextStatus.textContent = "";
    pdfTextStatus.hidden = true;
    reviewLabel.textContent = "Найти шаблонные формулировки";
    editedPreview = null;
    showLayout = !active;
    documentPage = 0;
  }
  const layout = Boolean(originalPreview && showLayout);
  documentView.hidden = !layout;
  $("#document-switch").hidden = !originalPreview || !active;
  $("#show-document").setAttribute("aria-pressed", String(layout));
  $("#show-review-text").setAttribute("aria-pressed", String(!layout));
  draftReview.hidden = layout || !active;
  $("#review-key").hidden = layout || !active || $("#review-key").dataset.hasFindings !== "true";
  if (!layout) {
    if (shownPreview) {
      shownPreview = null;
      previewRevision++;
      documentSurface.replaceChildren();
    }
    return;
  }
  if (approval && editedPreview?.key !== approval) {
    const accepted = approval;
    editedPreview = {
      key:accepted,
      load:() => jsonRequest("/document-preview/" + accepted.job.token, {ids:accepted.ids})
    };
  }
  const version = approval ? editedPreview : originalPreview;
  if (shownPreview !== version) displayDocument(version);
}
async function displayDocument(version) {
  if (shownPreview !== version) documentPages.hidden = true;
  shownPreview = version;
  const seq = ++previewRevision;
  const current = () => seq === previewRevision;
  documentView.setAttribute("aria-busy", "true");
  documentSurface.replaceChildren();
  previewStatus.textContent = "Открываем документ…";
  try {
    version.ready ||= version.load().then(response => response.json());
    const info = await version.ready;
    if (!current()) return;
    if (version === originalPreview && info.analysis_note) {
      pdfTextStatus.textContent = info.analysis_note;
      pdfTextStatus.hidden = false;
      if (info.scan_supported) reviewLabel.textContent = "Распознать и проверить";
    }
    const base = "/document-preview/" + info.token;
    if (info.format === "html") {
      const frame = el("iframe");
      frame.setAttribute("sandbox", "");
      frame.title = "Предпросмотр HTML";
      frame.onload = () => {
        if (!current()) return;
        documentView.setAttribute("aria-busy", "false");
        previewStatus.textContent = "";
      };
      frame.src = base + "/html";
      documentSurface.append(frame);
    } else {
      documentPage = Math.min(documentPage, info.pages - 1);
      const label = (info.format === "slides" ? "Слайд " : "Страница ") + (documentPage + 1);
      $("#document-page-number").textContent = label + " из " + info.pages;
      $("#previous-page").disabled = documentPage === 0;
      $("#next-page").disabled = documentPage + 1 === info.pages;
      documentPages.hidden = false;
      const image = el("img");
      image.alt = label;
      image.onload = () => {
        if (!current()) return;
        documentView.setAttribute("aria-busy", "false");
        previewStatus.textContent = "";
      };
      image.onerror = () => {
        if (!current()) return;
        documentSurface.replaceChildren();
        documentView.setAttribute("aria-busy", "false");
        previewStatus.textContent = "Страница недоступна. Откройте документ ещё раз.";
      };
      image.src = base + "/pages/" + documentPage;
      documentSurface.append(image);
    }
  } catch (error) {
    if (!current()) return;
    documentView.setAttribute("aria-busy", "false");
    previewStatus.textContent = error.message + (active ? " Текст доступен во вкладке «Текст и правки»." : "");
  }
}
$("#show-document").onclick = () => { showLayout = true; syncDocumentView(); };
$("#show-review-text").onclick = () => { showLayout = false; syncDocumentView(); };
$("#previous-page").onclick = () => { documentPage--; displayDocument(shownPreview); };
$("#next-page").onclick = () => { documentPage++; displayDocument(shownPreview); };
function confirmedFindings(job) {
  return job.review_view.cases
    .filter(item => item.group === "flag")
    .map(item => job[item.collection][item.index]);
}
function chosenFindings(job) {
  const personal = (job.personal_matches || []).filter(f => f.kind !== "exception");
  const similar = fields.share_examples.checked ? job.personal_variants || [] : [];
  const chosen = [];
  const blocks = new Map();
  for (const f of [...personal, ...confirmedFindings(job), ...similar]) {
    if (!job.blocks[Number(f.block_id)]?.edit || chosen.length === 500) continue;
    if (!blocks.has(f.block_id)) blocks.set(f.block_id, []);
    const ranges = blocks.get(f.block_id);
    if (ranges.some(r => r.start < f.end && f.start < r.end)) continue;
    ranges.push(f);
    chosen.push(f);
  }
  return chosen;
}
function requestReplacements(findings) {
  return jsonRequest("/rewrite/" + diagnosis.token, {
    ids:findings.map(f => f.id),
    style:fields.style.value,
    length:fields.namedItem("length").value,
    precision:fields.precision.value,
    terms:fields.terms.value.split(/\n/).map(s => s.trim()).filter(Boolean),
    share_examples:fields.share_examples.checked
  }).then(response => response.json());
}
function applyEdits(text, edits) {
  const chars = Array.from(text);
  let cursor = 0;
  const pieces = [];
  for (const {start, end, after} of edits) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor ||
        end < start || end > chars.length || typeof after !== "string") return null;
    pieces.push(chars.slice(cursor, start).join(""), after);
    cursor = end;
  }
  pieces.push(chars.slice(cursor).join(""));
  return pieces.join("");
}
function proposalEdits(job, findings) {
  const edits = [];
  for (const change of job.changes) {
    const block = job.blocks[Number(change.id)];
    const selected = findings.filter(f => f.block_id === block.id);
    if (!selected.length || block.text === change.after) continue;
    const chars = Array.from(block.text);
    const parts = change.diff || [];
    const anchors = parts.map(part => selected.find(f => f.start === part.start && f.end === part.end));
    if (parts.length && anchors.every(Boolean) && applyEdits(block.text, parts) === change.after) {
      parts.forEach((part, index) => {
        if (chars.slice(part.start, part.end).join("") !== part.after) {
          edits.push({...part, blockId:block.id, findings:[anchors[index]], deferred:false});
        }
      });
      continue;
    }
    // A verified whole-block change can cover several findings. Review it as one proposal.
    const start = Math.min(...selected.map(f => f.start), ...parts.map(p => p.start));
    const end = Math.max(...selected.map(f => f.end), ...parts.map(p => p.end));
    const before = chars.slice(0, start).join("");
    const after = chars.slice(end).join("");
    const output = change.after;
    if (output.startsWith(before) && output.endsWith(after) && before.length + after.length <= output.length) {
      edits.push({start, end, after:output.slice(before.length, output.length - after.length),
        blockId:block.id, findings:selected, deferred:false});
    } else {
      edits.push({start:0, end:chars.length, after:output,
        blockId:block.id, findings:selected, deferred:false});
    }
  }
  return edits;
}
function highlightRange(node, chars, start, end, findings) {
  const anchors = [];
  for (const f of findings) {
    if (f.start >= end || f.end <= start || chars.slice(f.start, f.end).join("") !== f.quote) continue;
    const a = Math.max(start, f.start), b = Math.min(end, f.end);
    anchors.push({start:a - start, end:b - start, quote:chars.slice(a, b).join("")});
  }
  markedText(node, chars.slice(start, end).join(""), anchors);
}
function inlineProposal(edit, chars, findings) {
  const pair = el("span", "", "inline-pair");
  pair.dataset.blockId = edit.blockId;
  const source = el("span", "", "inline-source");
  source.tabIndex = 0;
  const anchors = findings.filter(f => f.start < edit.end && f.end > edit.start);
  highlightRange(source, chars, edit.start, edit.end, anchors);
  const toolbar = el("span", "", "inline-toolbar");
  const keep = el("button", "✓", "inline-option");
  const undo = el("button", "↶", "inline-option");
  for (const [control, label] of [[keep,"Оставить как есть"],[undo,"Вернуть предложенную правку"]]) {
    control.type = "button";
    control.setAttribute("aria-label", label);
    control.dataset.tooltip = label;
    toolbar.append(control);
  }
  const proposed = el("ins", "", "inline-proposal");
  const arrow = el("span", "→", "inline-arrow");
  arrow.setAttribute("aria-hidden", "true");
  proposed.append(arrow, el("mark", edit.after || "Удалить фрагмент"));
  function update() {
    proposed.hidden = edit.deferred;
    undo.disabled = !edit.deferred;
    keep.disabled = edit.deferred;
    pair.classList.toggle("deferred", edit.deferred);
  }
  function toggle(deferred) {
    edit.deferred = deferred;
    update();
    invalidateApproval();
    (deferred ? undo : keep).focus({preventScroll:true});
  }
  keep.onclick = () => toggle(true);
  undo.onclick = () => toggle(false);
  source.addEventListener("click", e => {
    if (!toolbar.contains(e.target)) source.focus({preventScroll:true});
  });
  update();
  source.append(toolbar);
  pair.append(source, proposed);
  return pair;
}
function renderDraft(job) {
  draftReview.replaceChildren();
  $("#text-pane").hidden = true;
  $("#edit-draft").hidden = mode !== "text";
  draftReview.hidden = false;
  const applied = approval ? inlineEdits.filter(edit => !edit.deferred && approval.ids.includes(edit.blockId)) : null;
  const draftState = $("#draft-state");
  draftState.hidden = false;
  draftState.textContent = applied ? "Правки применены" : "Текст проверен";
  draftState.classList.toggle("is-applied", Boolean(applied));
  const flags = [...confirmedFindings(job), ...(job.personal_matches || []).filter(f => f.kind !== "exception"),
    ...inlineEdits.flatMap(edit => edit.findings)];
  const count = new Set(flags.map(f => [f.block_id, f.start, f.end].join("/"))).size;
  $("#review-key").dataset.hasFindings = String(Boolean(count));
  $(".key-original").hidden = Boolean(applied);
  $(".key-proposed").hidden = !inlineEdits.length;
  $(".key-proposed").textContent = applied ? "Принятая замена" : "Предложение";
  const quantity = applied ? applied.length : count;
  $("#document-count").hidden = !quantity;
  $("#document-count").textContent = quantity;
  const word = applied ? {one:"правка",few:"правки",many:"правок",other:"правок"} :
    {one:"замечание",few:"замечания",many:"замечаний",other:"замечаний"};
  $("#review-count").textContent = quantity + " " + word[new Intl.PluralRules("ru").select(quantity)];
  const rawLines = mode === "text" && [".txt",".md"].includes(job.ext)
    ? fields.text.value.split(/\r\n|\n|\r/) : null;
  let previousLine = -1;
  for (const block of job.blocks) {
    const line = el("div", "", "document-block");
    const paragraph = el("p", block.prefix || "");
    const chars = Array.from(block.text);
    const findings = applied ? [] : flags.filter(f => f.block_id === block.id);
    let cursor = 0;
    for (const edit of (applied || inlineEdits).filter(e => e.blockId === block.id)) {
      highlightRange(paragraph, chars, cursor, edit.start, findings);
      if (!applied) paragraph.append(inlineProposal(edit, chars, findings));
      else if (edit.after) paragraph.append(el("mark", edit.after, "applied-edit"));
      cursor = edit.end;
    }
    highlightRange(paragraph, chars, cursor, chars.length, findings);
    if (rawLines && Number.isInteger(block.line)) {
      for (const blank of rawLines.slice(previousLine + 1, Math.max(previousLine + 1, block.line))) {
        draftReview.append(el("p", blank || "\u00a0", "draft-line"));
      }
      line.classList.add("draft-line");
      previousLine = block.line;
    }
    line.append(paragraph);
    draftReview.append(line);
  }
  if (rawLines) {
    for (const last of rawLines.slice(previousLine + 1)) draftReview.append(el("p", last || "\u00a0", "draft-line"));
  }
  reviewTargets = [...draftReview.querySelectorAll(".inline-source, mark:not(.inline-pair mark)")];
  reviewCursor = -1;
  reviewNav.hidden = reviewTargets.length < 2;
  reviewPosition.textContent = applied ? "По правкам" : "По замечаниям";
}
function moveToFinding(step) {
  const total = reviewTargets.length;
  if (!total) return;
  reviewTargets[reviewCursor]?.classList.remove("is-current");
  const from = reviewCursor === -1 && step < 0 ? 0 : reviewCursor;
  reviewCursor = (from + step + total) % total;
  const target = reviewTargets[reviewCursor];
  target.classList.add("is-current");
  target.scrollIntoView({block:"nearest", inline:"nearest"});
  reviewPosition.textContent = (reviewCursor + 1) + " из " + total;
}
$("#previous-finding").onclick = () => moveToFinding(-1);
$("#next-finding").onclick = () => moveToFinding(1);
function renderVersion() {
  const scrollTop = draftReview.scrollTop;
  renderDraft(active);
  syncDocumentView();
  draftReview.scrollTop = scrollTop;
}
function selectedVersion() {
  const wanted = inlineEdits.filter(edit => !edit.deferred);
  const ids = new Set(wanted.map(edit => edit.blockId));
  if (inlineEdits.some(edit => edit.deferred && ids.has(edit.blockId))) return null;
  return {job:active, ids:[...ids]};
}
function updateApproval() {
  const agree = $("#accept-edits"), save = $("#save-draft");
  if (!agree || !save) return;
  const count = inlineEdits.filter(edit => !edit.deferred).length;
  agree.disabled = !count;
  save.disabled = Boolean(count && !approval) || save.dataset.busy === "true";
  for (const option of result.querySelectorAll(".accepted-export")) option.disabled = !approval;
}
function invalidateApproval() {
  approvalRevision++;
  approval = null;
  const agree = $("#accept-edits");
  if (agree) agree.checked = false;
  statusBox.textContent = "";
  updateApproval();
}
async function confirmEdits(agree) {
  const seq = ++approvalRevision;
  approval = null;
  updateApproval();
  if (!agree.checked) {
    statusBox.textContent = "";
    renderVersion();
    return;
  }
  const selected = selectedVersion();
  if (selected) {
    approval = selected;
    statusBox.textContent = "";
    renderVersion();
    updateApproval();
    return;
  }
  // Export accepts verified block IDs. A partial block needs its own verified proposal.
  statusBox.textContent = "Проверяем оставшиеся правки в абзаце…";
  try {
    const wanted = inlineEdits.filter(edit => !edit.deferred);
    const findings = wanted.flatMap(edit => edit.findings);
    const job = await requestReplacements(findings);
    if (seq !== approvalRevision) return;
    const ids = [...new Set(wanted.map(edit => edit.blockId))];
    const actual = new Map(job.changes.map(change => [change.id, change.after]));
    if (actual.size !== ids.length || ids.some(id => actual.get(id) !== applyEdits(
      job.blocks[Number(id)].text, wanted.filter(edit => edit.blockId === id)
    ))) throw Error("Оставшиеся правки в этом абзаце не удалось подтвердить в показанном виде.");
    approval = {job, ids};
    statusBox.textContent = "";
    renderVersion();
  } catch (error) {
    if (seq !== approvalRevision) return;
    agree.checked = false;
    statusBox.textContent = error.message;
  }
  updateApproval();
}
function showActions(job) {
  reviewActions.replaceChildren();
  reviewActions.hidden = false;
  const choice = selection("accept-edits", "", "Принять правки", true);
  const agree = choice.querySelector("input");
  agree.id = "accept-edits";
  agree.onchange = () => confirmEdits(agree);
  const save = el("button", mode === "text" ? "Скачать текст" : "Скачать файл", "primary");
  save.type = "button";
  save.id = "save-draft";
  save.onclick = async () => {
    const chosen = approval || selectedVersion();
    if (!chosen || (chosen.ids.length && !approval)) return;
    const seq = approvalRevision;
    const stillSelected = () => seq === approvalRevision && active === job;
    const label = save.textContent;
    save.dataset.busy = "true";
    save.textContent = "Готовим файл…";
    statusBox.textContent = "";
    updateApproval();
    try {
      if (await exportDocument(chosen, "native", stillSelected)) {
        statusBox.textContent = "Копия отправлена в загрузки браузера.";
      }
    } catch (error) {
      if (stillSelected()) {
        statusBox.textContent = "Копия не скачана. " + error.message;
        if (job.ext === ".pdf" && chosen.ids.length) {
          statusBox.append(" ", button("Скачать PDF с комментариями", async () => {
            if (await exportDocument(chosen, "annotate", stillSelected)) {
              statusBox.textContent = "PDF с комментариями отправлен в загрузки браузера.";
            }
          }, "link"));
        }
      }
    } finally {
      delete save.dataset.busy;
      save.textContent = label;
      updateApproval();
    }
  };
  if (inlineEdits.length) reviewActions.append(choice);
  reviewActions.append(save);
  updateApproval();
}
function showDetails(job) {
  result.replaceChildren();
  const view = job.review_view;
  const notes = {
    edits:new Map(inlineEdits.flatMap(edit => edit.findings.map(f => [f.id, edit]))),
    changes:new Map(job.changes.map(change => [change.id, change])),
    refusals:new Map((job.refusals || []).map(refusal => [refusal.block_id, refusal]))
  };
  const reviewDetails = el("details", "", "result-details review-details");
  const title = job.detector === "offline" ? "Замечания локальных правил" : "Замечания";
  reviewDetails.append(el("summary", title));
  reviewDetails.append(el("p", view.state + " · " + view.coverage, "hint"));
  for (const line of [...view.channels, ...view.notes]) reviewDetails.append(el("p", line, "hint"));
  for (const [group, label] of Object.entries(view.titles)) {
    const cases = view.cases
      .filter(item => item.group === group)
      .map(item => ({item, finding:job[item.collection][item.index]}))
      .sort((a,b) => Number(a.finding.block_id) - Number(b.finding.block_id) || a.finding.start - b.finding.start);
    if (!cases.length) continue;
    const groupNode = group === "flag" ? reviewDetails : el("details", "", "finding-group");
    if (group !== "flag") {
      groupNode.append(el("summary", label + " (" + cases.length + ")"));
      reviewDetails.append(groupNode);
    }
    for (const {item, finding} of cases) groupNode.append(findingDetails(job, finding, false, item, notes));
  }
  const personal = [...(job.personal_matches || []), ...(job.personal_variants || [])];
  if (personal.length) {
    const details = el("details", "", "finding-group");
    details.append(el("summary", "Совпадения с личными правилами"));
    for (const f of personal) details.append(findingDetails(job, f, true, null, notes));
    reviewDetails.append(details);
  }
  if (job.personal_example_count && job.detector !== "offline") {
    const agreement = selection("personal-consent", "", "Разрешаю передать модели этот черновик и мои личные примеры для поиска похожих фраз.", true);
    const consent = agreement.querySelector("input");
    const search = button("Найти похожие фразы", async () => {
      if (!consent.checked) return;
      const seq = ++revision;
      statusBox.textContent = "Ищем похожие фразы…";
      const updated = await (await jsonRequest("/personal-check/" + diagnosis.token,{share_examples:true})).json();
      if (seq === revision) {
        diagnosis = updated;
        await prepareReplacements(updated, seq);
      }
    });
    search.disabled = true;
    consent.onchange = () => { search.disabled = !consent.checked; };
    reviewDetails.append(agreement, search);
  }
  result.append(reviewDetails);

  const files = el("details", "", "result-details");
  const downloads = el("div", "", "actions");
  downloads.append(button("Скачать исходный файл", () => exportDocument(
    {job, ids:[]}, "native", () => active === job
  )));
  if (job.ext !== ".txt") {
    downloads.append(button("Скачать чистый текст", () => {
      const chosen = approval;
      return exportDocument(chosen || {job, ids:[]}, "text", () => active === job && approval === chosen);
    }));
  }
  if (job.ext === ".pdf" && inlineEdits.length) {
    downloads.append(button("PDF с комментариями к заменам", () => {
      const chosen = approval;
      if (chosen) return exportDocument(chosen, "annotate", () => approval === chosen);
    }, "accepted-export"));
  }
  files.append(el("summary", "Исходный файл и отчёты"), downloads, reports(job));
  result.append(files);
  const trace = el("details", "", "result-details");
  trace.append(el("summary","Ход проверки"), el("pre", JSON.stringify({consensus:job.consensus,stages:job.stages,trace:job.trace},null,2)));
  result.append(trace);
}
function show(job, findings = []) {
  active = job;
  inlineEdits = proposalEdits(job, findings);
  invalidateApproval();
  renderVersion();
  showDetails(job);
  showActions(job);
}
async function prepareReplacements(job, seq) {
  show(job);
  const findings = chosenFindings(job);
  if (!findings.length) {
    statusBox.textContent = job.review_view.state;
    return;
  }
  statusBox.textContent = "Подбираем и проверяем замены…";
  try {
    const updated = await requestReplacements(findings);
    if (seq !== revision) return;
    show(updated, findings);
    if (!inlineEdits.length) statusBox.textContent = "Подходящих замен нет. Причины — в замечаниях.";
  } catch (error) {
    if (seq === revision) statusBox.textContent = error.message;
  }
}
for (const id of ["text","file","showcase"]) {
  $("#tab-" + id).onclick = () => { if (mode !== id) selectMode(id); };
}
async function openExample(option) {
  reset();
  const seq = ++exampleRequest, name = option.dataset.example;
  openedExample = null;
  syncDocumentView();
  for (const entry of $("#showcase-choice").children) entry.setAttribute("aria-pressed", String(entry === option));
  $("#showcase-preview").hidden = true;
  $("#showcase-status").textContent = "Открываем документ…";
  fields.context.value = fields.source.value = fields.terms.value = "";
  fields.share_document.checked = fields.share_examples.checked = false;
  fields.analysis_mode.value = "local";
  updateConsent();
  fields.namedItem("length").value = name.endsWith(".pptx") ? "fit" : "short";
  try {
    const url = "/examples/" + encodeURIComponent(name);
    const example = await (await send(url)).json();
    if (seq !== exampleRequest) return;
    openedExample = example;
    fields.context.value = example.brief;
    $("#showcase-download").href = url + "/download";
    $("#showcase-preview").hidden = false;
    $("#showcase-status").textContent = "";
    syncDocumentView();
  } catch (error) {
    if (seq === exampleRequest) $("#showcase-status").textContent = error.message;
  }
}
for (const option of $("#showcase-choice").children) option.onclick = () => openExample(option);
function updateConsent() {
  const configured = document.body.dataset.modelsAvailable === "true";
  $("#mode-models").disabled = !configured;
  if (!configured) fields.analysis_mode.value = "local";
  const models = configured && fields.analysis_mode.value === "models";
  $("#model-availability").hidden = configured;
  $("#document-agreement").hidden = !models;
  $("#share-examples-setting").hidden = !models;
  $("#audience-help").textContent = models
    ? "Подскажите модели, кто читает текст и что ему нужно понять или сделать."
    : "Аудитория и задача помогают модели учесть контекст. Для локальной проверки поле можно оставить пустым.";
  fields.share_document.required = models;
  if (!models) fields.share_document.checked = false;
}
updateConsent();
form.oninput = e => {
  if (!e.target.name) return;
  if (["analysis_mode","text","file","format","context","source"].includes(e.target.name)) {
    fields.share_document.checked = false;
    fields.share_examples.checked = false;
    updateConsent();
  }
  const changedSettings = active && ["style","length","precision","terms","share_examples"].includes(e.target.name);
  reset();
  if (changedSettings) reviewStatus.textContent = "Настройки изменились. Запустите проверку ещё раз.";
  if (e.target === fields.text) count();
};
const fileDrop = $("#file-drop"), fileStatus = $("#file-status");
fields.file.onchange = () => {
  const file = fields.file.files[0];
  selectMode("file");
  fileStatus.textContent = "";
  fileDrop.classList.toggle("has-file", Boolean(file));
  $("#file-title").textContent = file?.name || "Перетащите файл сюда";
  $("#file-action").textContent = file ? "Заменить файл" : "Выбрать файл";
  if (file?.name.toLowerCase().endsWith(".pptx")) fields.namedItem("length").value = "fit";
};
fileDrop.addEventListener("dragover", event => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  fileDrop.classList.add("is-dragging");
});
fileDrop.addEventListener("dragleave", event => {
  if (!fileDrop.contains(event.relatedTarget)) fileDrop.classList.remove("is-dragging");
});
fileDrop.addEventListener("drop", event => {
  event.preventDefault();
  fileDrop.classList.remove("is-dragging");
  const files = event.dataTransfer.files;
  if (files.length !== 1) {
    fileStatus.textContent = "Перетащите один файл.";
    return;
  }
  if (!fields.file.accept.split(",").some(ext => files[0].name.toLowerCase().endsWith(ext))) {
    fileStatus.textContent = "Выберите файл одного из указанных форматов.";
    return;
  }
  fields.file.files = files;
  fields.file.dispatchEvent(new Event("change", {bubbles:true}));
});
$("#example").onclick = () => {
  if (!remainingExamples.length) remainingExamples = [...draftExamples];
  const available = remainingExamples.filter(example => example !== lastExample);
  const example = available[Math.floor(Math.random() * available.length)];
  remainingExamples = remainingExamples.filter(item => item !== example);
  lastExample = example;
  selectMode("text");
  fields.format.value = example.format;
  fields.text.value = example.text;
  count(); fields.text.focus();
};
$("#edit-draft").onclick = async () => {
  const button = $("#edit-draft");
  const accepted = approval;
  button.disabled = true;
  try {
    if (accepted) {
      const result = await jsonRequest("/export/" + accepted.job.token, {ids:accepted.ids, mode:"native"});
      const value = await result.text();
      if (approval !== accepted) return;
      fields.text.value = value;
    }
    reset();
    count();
    fields.text.focus();
  } catch (error) {
    if (approval === accepted) statusBox.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
form.onsubmit = async e => {
  e.preventDefault();
  if ($("#review").disabled) return;
  reset();
  const seq = revision, payload = new FormData(form);
  if (mode === "file" && !fields.file.files.length) {reviewStatus.textContent = "Выберите файл."; fields.file.focus(); return;}
  if (mode === "text" && !fields.text.value.trim()) {reviewStatus.textContent = "Введите текст черновика."; fields.text.focus(); return;}
  if (mode === "showcase" && !openedExample) {reviewStatus.textContent = "Откройте пример для проверки."; $("#showcase-choice button").focus(); return;}
  if (mode !== "file") payload.delete("file");
  if (mode !== "text") payload.delete("text");
  if (mode === "showcase") {
    payload.set("showcase", openedExample.name);
    payload.set("showcase_revision", openedExample.revision);
  }
  payload.delete("share_examples");
  payload.set("exact_terms", JSON.stringify(fields.terms.value.split(/\n/).map(s=>s.trim()).filter(Boolean)));
  $("#review").disabled = true;
  reviewStatus.textContent = fields.analysis_mode.value === "models" ? "Идёт проверка моделями…" : "Идёт проверка локальными правилами…";
  const started = Date.now(), timer = el("span");
  timer.setAttribute("aria-hidden", "true"); reviewStatus.append(timer);
  reviewTimer = setInterval(() => { timer.textContent = " " + Math.floor((Date.now() - started) / 1000) + " с"; }, 1000);
  try {
    if (originalPreview?.pdf && originalPreview.ready) {
      const info = await originalPreview.ready.catch(() => null);
      if (seq !== revision) return;
      if (info?.text_pages === 0) {
        if (!info.scan_supported) {
          reviewStatus.textContent = info.analysis_note;
          return;
        }
        clearInterval(reviewTimer);
        reviewStatus.textContent = "Распознаём текст на скане…";
        const response = await send("/document-preview/" + info.token + "/ocr", {method:"POST"});
        const {text} = await response.json();
        if (seq !== revision) return;
        selectMode("text");
        fields.format.value = "txt";
        fields.text.value = text;
        count();
        form.requestSubmit();
        return;
      }
    }
    const job = await (await send("/review",{method:"POST",body:payload})).json();
    if (seq === revision) {
      clearInterval(reviewTimer);
      reviewStatus.textContent = "";
      diagnosis = job;
      showLayout = false;
      const preparation = prepareReplacements(job, seq);
      draftReview.focus({preventScroll:true});
      draftReview.scrollIntoView({block:"nearest"});
      await preparation;
    }
  } catch (error) {if (seq === revision) reviewStatus.textContent = error.message;}
  finally {if (seq === revision) {clearInterval(reviewTimer); $("#review").disabled = false;}}
};
const memory = $("#memory"), rules = $("#rules"), ruleForm = $("#rule-form"), ruleStatus = $("#rule-status");
function renderRules(items) {
  rules.replaceChildren();
  if (!items.length) rules.append(el("p", "Личных правил пока нет.", "hint"));
  for (const item of items) {
    const line = el("div","","entry");
    line.append(el("strong",item.before), el("p",item.kind === "example" ? "Предпочитаю: "+item.after : "Оставлять эту фразу"));
    if (item.note) line.append(el("small",item.note));
    const del = el("button","Удалить");
    del.type = "button";
    del.onclick = async () => {
      try {renderRules(await (await send("/preferences/"+item.id,{method:"DELETE"})).json()); ruleStatus.textContent = "Запись удалена."; reset();}
      catch (e) {ruleStatus.textContent = e.message;}
    };
    line.append(el("div")); line.lastChild.append(del); rules.append(line);
  }
}
$("#open-memory").onclick = async () => {
  ruleStatus.textContent = ""; rules.replaceChildren();
  memory.showModal();
  try {renderRules(await (await send("/preferences")).json());}
  catch (e) {ruleStatus.textContent = e.message;}
};
$("#close-memory").onclick = () => memory.close();
const toggleAfter = () => {
  const exception = ruleForm.elements.kind.value === "exception";
  $("#rule-after").hidden = exception; ruleForm.elements.after.required = !exception;
};
ruleForm.elements.kind.onchange = toggleAfter;
ruleForm.onsubmit = async e => {
  e.preventDefault();
  try {
    renderRules(await (await jsonRequest("/preferences",Object.fromEntries(new FormData(ruleForm)))).json());
    ruleForm.reset(); toggleAfter(); ruleStatus.textContent = "Запись сохранена."; reset();
  } catch (error) {ruleStatus.textContent = error.message;}
};
