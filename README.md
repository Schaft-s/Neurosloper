# По делу

Редактор русскоязычных текстов и документов. После загрузки Word, PDF, PowerPoint или HTML открывается предпросмотр. После проверки можно выбрать замены и скачать копию с принятыми правками.

## Запуск веб-редактора

Из каталога po_delu выполните:

    python3.11 -m venv .venv
    .venv/bin/python -m pip install -r requirements.txt
    PO_DELU_REQUIRE_MODEL_CONSENT=1 .venv/bin/uvicorn web:app --host 127.0.0.1 --port 8000

Откройте http://127.0.0.1:8000. Для предпросмотра Word и PowerPoint установите LibreOffice Writer и Impress. Их можно получить вместе со шрифтами, собрав образ по Dockerfile из каталога po_delu.

## Демо на Streamlit

Для Streamlit Community Cloud выберите ветку codex/streamlit-demo и файл po_delu/streamlit_demo/app.py. В Advanced settings выберите Python 3.11 и оставьте Secrets пустым. Демо использует локальные правила и показывает правки в интерфейсе Streamlit.
