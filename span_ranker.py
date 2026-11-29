"""CPU-only Russian span selector. The trained coefficients contain hashed feature IDs."""

import hashlib
import json
import math
import re
from functools import lru_cache
from pathlib import Path

MODEL = Path(__file__).with_name("span_weights.json")
WORD = re.compile(r"[а-яёa-z]+|\d+", re.I)
SENTENCE = re.compile(r"[^.!?…\n]+(?:[.!?…]+[»”\"]?|$)")
# Cues describe possible reader problems. Their presence alone does not decide the label.
CUES = {
    "scope": r"горизонт|нов\w+ (?:уров|эр[уы]|глав|возможност)|перспектив|прорыв|безгранич|впервые в истории|качественно нов|прочн\w+ фундамент",
    "praise": r"уникальн|незабываем|вдохнов|невероятн|выдающ|неоценим|бесценн|поистине|исключительн|особую роль",
    "general": r"важн\w+ (?:роль|шаг|част|аспект)|игра\w+ .*роль|имеет большое значение|в современном мире|неотъемлем|ключев\w+ (?:роль|значени)|с каждым дн",
    "intro": r"^(конечно|безусловно|вот (?:пример|несколько)|ниже (?:представ|привед)|следует отметить|стоит отметить|важно отметить|в заключени|таким образом)",
    "closing": r"надеюсь|успехов|удачи|не упустите|вместе мы|смело |служит ярким|говорит сам[оа]? за себя",
    "bureau": r"осуществл|в рамках|реализаци\w+ (?:мероприяти|процесс)|в целях обеспечения|направлен\w+ на|данн\w+ (?:мероприяти|направлени)",
    "contrast": r"не просто|больше,? чем|не только|с одной стороны",
    "evidence": r"\d|согласно|в протоколе|по данным|источник|замер|выборк|цитат",
}
PATTERNS = {k: re.compile(v, re.I) for k, v in CUES.items()}
QUOTED = re.compile(r"«[^»\n]{1,1500}»|“[^”\n]{1,1500}”|\"[^\"\n]{1,1500}\"")


def words(s):
    return [w.lower().replace("ё", "е") for w in WORD.findall(s)]


def stem(w):
    return w[:6] if len(w) > 6 else w


@lru_cache(maxsize=32768)
def slot(feature):
    return int.from_bytes(
        hashlib.blake2s(feature.encode(), digest_size=2).digest(), "little"
    )


def features(quote, context, *, opening=False, closing=False):
    toks = words(quote)
    seq = [stem(w) for w in toks]
    flags = set()
    flags.update("w/" + w for w in seq)
    flags.update("bi/" + a + " " + b for a, b in zip(seq, seq[1:]))
    flags.update("start/" + w for w in seq[:2])
    flags.update("end/" + w for w in seq[-2:])
    flags.update("suffix/" + w[-4:] for w in toks if len(w) >= 6)
    flags.add("length/" + str(min(len(seq) // 6, 7)))
    if any(c.isdigit() for c in quote):
        flags.add("number")
    if opening:
        flags.add("opening")
    if closing:
        flags.add("closing")
    if quote.rstrip().endswith(":"):
        flags.add("colon")
    if quote.rstrip().endswith("!"):
        flags.add("exclamation")
    if QUOTED.search(quote):
        flags.add("quote")
    task = {stem(w) for w in words(context) if len(w) > 3}
    overlap = len(task.intersection(seq)) / max(1, len(set(seq)))
    flags.add("task_overlap/" + str(min(int(overlap * 6), 3)))
    for name, pat in PATTERNS.items():
        if pat.search(quote):
            flags.add("cue/" + name)
            if closing:
                flags.add("closing/" + name)
    return sorted({slot(f) for f in flags})


def intervals(text):
    """Return exact sentence-sized candidates within a single original block."""
    for m in SENTENCE.finditer(text):
        value = m[0]
        left = len(value) - len(value.lstrip())
        left += len(re.match(r"(?:[-*•]\s+|\d+[.)]\s+)?", value[left:])[0])
        end = m.start() + len(value.rstrip())
        start = m.start() + left
        if 12 <= end - start <= 1100 and len(words(text[start:end])) >= 3:
            yield start, end


@lru_cache(maxsize=1)
def model():
    p = json.loads(MODEL.read_text())
    return p["bias"], {int(k): v for k, v in p["weights"].items()}, p["threshold"]


def rank(text, context, opening=False, closing=False):
    bias, weights, threshold = model()
    candidates = list(intervals(text))
    for i, (a, b) in enumerate(candidates):
        q = text[a:b]
        score = bias + sum(
            weights.get(f, 0.0)
            for f in features(
                q,
                context,
                opening=opening and i == 0,
                closing=closing and i == len(candidates) - 1,
            )
        )
        yield dict(
            start=a,
            end=b,
            score=round(1 / (1 + math.exp(-max(-40, min(40, score)))), 6),
            quote=q,
        )


def document_candidates(blocks, context):
    editorial = [b for b in blocks if b.get("editorial", True)]
    for index, block in enumerate(editorial):
        for row in rank(
            block["text"], context, index == 0, index == len(editorial) - 1
        ):
            yield block["id"], row
