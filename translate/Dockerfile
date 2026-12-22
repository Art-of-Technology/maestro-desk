# Respovia built-in translation service (Dokploy: Docker Context Path =
# translate, Dockerfile = translate/Dockerfile). Internal only: no domain.
#
# Models: University of Helsinki Opus-MT "tc-big" (CC-BY 4.0), converted to
# CTranslate2 int8 at build time and baked into the image. A folder
# /models/<source>-<target> is one
# direction; pairs without English go through English.
#
# Platform Admins install additional verified packages through Settings.
# Mount persistent storage at /data; see docs/ai-setup.md for catalogue updates.
FROM python:3.11-slim AS tooling
RUN pip install --no-cache-dir torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir "transformers==4.57.6" "sentencepiece==0.2.3" "ctranslate2==4.9.3" "huggingface_hub==0.36.2"
FROM tooling AS convert
COPY convert.py /convert.py
# name=repository@revision (the revision pins the exact model files)
ENV MODELS="es-en=Helsinki-NLP/opus-mt-tc-big-cat_oci_spa-en@bf61da0ad53492bb780ec0b2c52981b9c95332e9 fi-en=Helsinki-NLP/opus-mt-tc-big-fi-en@956e13710061738d21f677e4ed16a56546511c0f en-es=Helsinki-NLP/opus-mt-tc-big-en-es@8f4d4924189681076e9c642b2fd85278d793fd4d en-fi=Helsinki-NLP/opus-mt-tc-big-en-fi@8e570bbad861fb72104883353cf307ce1fe7b5e0"
RUN python /convert.py

FROM python:3.11-slim
RUN pip install --no-cache-dir "ctranslate2==4.9.3" "sentencepiece==0.2.3" \
 && useradd --create-home --uid 10001 translate
# One layer per model keeps each upload to the registry small.
COPY --from=convert /models/es-en /models/es-en
COPY --from=convert /models/fi-en /models/fi-en
COPY --from=convert /models/en-es /models/en-es
COPY --from=convert /models/en-fi /models/en-fi
COPY server.py terms.json packages.py check_package.py catalogue.json /app/
RUN mkdir -p /data/packages && chown -R translate:translate /data
USER translate
# Large blocks (model weights) are given back to the system the moment a model
# is unloaded, instead of being kept for reuse; few arenas keep the rest small.
ENV PORT=5000 PYTHONUNBUFFERED=1 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=131072 MALLOC_ARENA_MAX=2
EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:5000/health', timeout=4).status == 200 else 1)"
CMD ["python", "/app/server.py"]
