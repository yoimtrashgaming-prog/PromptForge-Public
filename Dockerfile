# PromptForge — Podman/Docker container
# Node 22 + Python 3 for the randomizer script. Debian-based because
# onnxruntime-node requires glibc (won't work on alpine).

FROM node:22-slim

WORKDIR /app

# Python for scripts/randomizer.py, openssl for self-signed TLS cert generation.
# ffmpeg (with ffprobe) for video and audio references (11 Nov 2026): without
# it a reference clip goes to the model as notes and tags only, and H3 never
# sees a frame of it. See server/media.mjs.
RUN apt-get update && apt-get install -y --no-install-recommends python3 curl openssl ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# Ensure data and logs directories exist and are writable by the host user
RUN mkdir -p /app/data /app/logs && chmod -R 775 /app/data /app/logs

EXPOSE 8090

# Listen on every interface inside the container. The app's own default is
# 127.0.0.1, which in a container is reachable from nowhere: a plain
# `docker run -p 8090:8090` served nothing until this (found 3 Oct 2026).
# compose.yaml sets the same; this covers running the image without it.
ENV PROMPTFORGE_BIND=0.0.0.0

# Same reason for the LLM: config/server.yaml's 127.0.0.1 is the container
# itself, so a plain `docker run` reported every model offline (found 16 Oct
# 2026). Ollama on the host, as compose.yaml has it. The setup wizard and the
# admin Backend panel still override it (data/backend.json).
ENV PROMPTFORGE_LLM_BASE_URL=http://host.docker.internal:11434/v1

# Fetches the third-party H3 documents the image does not carry, then starts
# the server. See scripts/docker-start.sh.
CMD ["sh", "scripts/docker-start.sh"]
