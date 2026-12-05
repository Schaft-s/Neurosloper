FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    libreoffice-impress libreoffice-writer fonts-dejavu-core fonts-liberation \
    tesseract-ocr tesseract-ocr-rus tesseract-ocr-eng && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
RUN useradd -m editor
USER editor
EXPOSE 8000
CMD ["uvicorn","web:app","--host","0.0.0.0","--port","8000"]
