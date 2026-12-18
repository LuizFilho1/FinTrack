FROM python:3.13-slim

ENV PORT=8080 \
    FINTRACK_PUBLIC_DEPLOYMENT=1 \
    FINTRACK_COOKIE_SECURE=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && addgroup --gid 1000 render-secrets \
    && adduser --system --uid 10001 --ingroup render-secrets fintrack

COPY --chown=fintrack:render-secrets . .

USER fintrack
EXPOSE 8080

CMD ["python", "server.py"]
