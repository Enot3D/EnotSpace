FROM ghcr.io/astral-sh/uv:0.13.9 AS uv
FROM python:3.12-slim-bookworm
COPY --from=uv /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends libseccomp2 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --create-home enot
WORKDIR /app
ENV UV_LINK_MODE=copy PYTHONUNBUFFERED=1 PATH="/app/.venv/bin:$PATH"
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-python-downloads
COPY enot ./enot
COPY alembic.ini ./
COPY migrations ./migrations
COPY ops/staging-api.sh ./ops/staging-api.sh
USER enot
EXPOSE 8000
CMD ["sh", "-c", "exec uvicorn enot.main:app --host 0.0.0.0 --port ${PORT:-8000} --no-access-log"]
