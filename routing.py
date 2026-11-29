"""Per-document model settings shared by both interfaces. Secrets stay server-side."""

import json
import os
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
from ipaddress import ip_address
from urllib.parse import urlsplit

ROUTES = {
    "local_llm": "Локальные модели",
    "openrouter": "Поиск и голосование в OpenRouter",
    "hybrid": "Локальный поиск и голосование в OpenRouter",
}
ROUTER_BASE = "https://openrouter.ai/api/v1"
DEFAULT_PANEL = "openai/gpt-5.4-mini,google/gemma-4-31b-it,qwen/qwen3-235b-a22b-2507"
_active = ContextVar("document_model_settings", default=None)


def setting(key, default=None):
    profile = _active.get()
    if profile is not None and key.startswith(("LLM_", "EDITOR_")):
        return profile.get(key, default)
    return os.getenv(key, default)


def local_host(base):
    url = urlsplit(base)
    host = url.hostname or ""
    allowed = {s.strip() for s in os.getenv("EDITOR_KEYLESS_HOSTS", "").split(",") if s.strip()}
    try:
        private = ip_address(host).is_private
    except ValueError:
        private = host == "localhost"
    if (url.scheme not in ("http", "https") or not host or url.username or url.password
            or url.query or url.fragment or not (private or host in allowed) or host == "openrouter.ai"):
        raise ValueError("Укажите адрес согласованного локального модельного сервера.")
    return host


def local_settings():
    base = os.getenv("PO_DELU_LOCAL_BASE_URL", "").rstrip("/")
    model = os.getenv("PO_DELU_LOCAL_MODEL", "").strip()
    if not base or not model:
        raise ValueError("Задайте PO_DELU_LOCAL_MODEL и PO_DELU_LOCAL_BASE_URL.")
    hosts = {local_host(base)}
    profile = {"LLM_BASE_URL": base, "LLM_MODEL": model, "LLM_API_KEY": os.getenv("PO_DELU_LOCAL_API_KEY", "")}
    for role in ("VERIFY", "REWRITER", "FIDELITY"):
        prefix = "PO_DELU_LOCAL_" + ("VERIFY" if role == "FIDELITY" else role)
        role_base = (os.getenv(prefix + "_BASE_URL") or base).rstrip("/")
        hosts.add(local_host(role_base))
        profile[f"EDITOR_{role}_BASE_URL"] = role_base
        profile[f"EDITOR_{role}_MODEL"] = os.getenv(prefix + "_MODEL") or model
        profile[f"EDITOR_{role}_API_KEY"] = os.getenv(prefix + "_API_KEY", "")
    profile["EDITOR_KEYLESS_HOSTS"] = ",".join(sorted(hosts))
    return profile


def profile_for(route):
    from provider import family

    if route not in ROUTES:
        raise ValueError("Неизвестный маршрут моделей.")
    if os.getenv("EDITOR_DETECTOR") in ("offline", "local_ml"):
        raise ValueError("На этом сервере включена только автономная проверка.")
    profile = local_settings() if route != "openrouter" else {}
    profile["EDITOR_API_JSON"] = "1"
    if route == "local_llm":
        return profile
    key = os.getenv("OPENROUTER_API_KEY", "")
    if not key:
        raise ValueError("Панель OpenRouter не настроена.")
    models = [m.strip() for m in os.getenv("PO_DELU_ROUTER_PANEL", DEFAULT_PANEL).split(",")]
    families = {family(m) for m in models}
    if not 2 <= len(models) <= 3 or None in families or len(families) != len(models):
        raise ValueError("Для панели OpenRouter укажите две или три модели разных известных семейств.")
    if route == "openrouter":
        profile.update(LLM_BASE_URL=ROUTER_BASE, LLM_MODEL=os.getenv("PO_DELU_ROUTER_MODEL") or models[0],
                       LLM_API_KEY=key)
    judges = [{"model": m, "base_url": ROUTER_BASE, "api_key_env": "OPENROUTER_API_KEY"} for m in models]
    profile.update(EDITOR_JUDGES_JSON=json.dumps(judges), EDITOR_VERIFICATION="reader_committee",
                   EDITOR_ALL_REVIEWERS="1", EDITOR_PARALLEL_VOTES="1", EDITOR_SEARCH_PROTOCOL="mcp",
                   EDITOR_REWRITER="minimal_edit", EDITOR_FIDELITY_POLICY="relations_v4")
    return profile


@contextmanager
def model_route(route):
    token = _active.set(profile_for(route) if route else None)
    try:
        yield
    finally:
        _active.reset(token)


def use_document_route(func):
    @wraps(func)
    async def run(job, *args, **kwargs):
        with model_route(job.get("model_route")):
            return await func(job, *args, **kwargs)
    return run


def is_routed_local(base):
    profile = _active.get()
    return profile is not None and base != ROUTER_BASE and any(
        value == base for key, value in profile.items() if key.endswith("_BASE_URL")
    )
