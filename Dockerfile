FROM node:22-bookworm

WORKDIR /app

# System tools the app shells out to at runtime:
#   unzip        - cross-check.ts, streaming raw text out of xlsx/hwpx files
#   zip          - building the ZIP archive / XLSX result downloads
#   poppler-utils - pdftotext, for extracting text from PDF attachments
#   antiword     - best-effort text extraction from legacy .doc files
#   binutils     - `strings`, fallback extractor for .doc and other binary files
#   python3/pip  - running scripts/extract-xls.py (legacy .xls support)
RUN apt-get update && apt-get install -y --no-install-recommends \
    zip \
    unzip \
    poppler-utils \
    antiword \
    binutils \
    python3 \
    python3-pip \
    && rm -rf /var/lib/apt/lists/*

# xlrd     - scripts/extract-xls.py (레거시 .xls)
# olefile  - scripts/extract-hwp.py (HWP 5.0 OLE 본문 추출)
RUN pip install --no-cache-dir --break-system-packages xlrd olefile pyxlsb

COPY . .

RUN corepack enable
RUN pnpm install --frozen-lockfile
RUN pnpm run build:railway

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "artifacts/api-server/dist/index.mjs"]
