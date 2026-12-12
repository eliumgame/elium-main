# TSA Elium : Python (stdlib) + binaire openssl. Aucune dépendance pip. Utilisateur non-root.
# TODO prod : épingler par digest (comme les autres images du dépôt) via dependabot.
FROM python:3.13-alpine
RUN apk add --no-cache openssl && adduser -D -u 10001 tsa
COPY tsa_server.py openssl-tsa.cnf /app/
USER 10001
ENV TSA_DIR=/var/lib/tsa TSA_CONF=/app/openssl-tsa.cnf TSA_PORT=8318 PYTHONUNBUFFERED=1
EXPOSE 8318
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:8318/healthz || exit 1
CMD ["python", "/app/tsa_server.py", "serve"]
