FROM node:22-bookworm-slim

ARG BUILD_VERSION=unknown
ENV BUILD_VERSION=$BUILD_VERSION

WORKDIR /app

# Native sherpa-onnx bindings need glibc; use Debian instead of Alpine.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates wget bzip2 libgomp1 libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm install --omit=dev

# Download the German Piper voice during image build (not into the Git repository).
RUN mkdir -p /opt/tts-models \
    && wget -q https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-de_DE-thorsten-low.tar.bz2 -O /tmp/thorsten-model.tar.bz2 \
    && tar -xjf /tmp/thorsten-model.tar.bz2 -C /opt/tts-models \
    && rm /tmp/thorsten-model.tar.bz2

COPY . .

EXPOSE 3000

CMD ["npm", "start"]
