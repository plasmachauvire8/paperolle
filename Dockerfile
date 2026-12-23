FROM python:3.13-slim-trixie

# LibreOffice sans interface, et des polices courantes pour respecter la mise en page.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui libreoffice-draw-nogui \
      fonts-liberation fonts-dejavu-core fonts-crosextra-carlito fonts-crosextra-caladea fonts-noto-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY LICENSE.md LICENSE_USE.md LICENSE_PAPEROLLE.md TRADEMARK.md THIRD_PARTY.md ./
COPY paperolle paperolle
RUN python -m compileall -q paperolle \
 && useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin paperolle \
 && install -d -o paperolle -g paperolle -m 700 /data /run/paperolle /logs

USER paperolle
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 DATA_DIR=/data LANG=C.UTF-8
VOLUME /data
EXPOSE 8080
CMD ["uvicorn", "paperolle.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8080", "--no-server-header"]
