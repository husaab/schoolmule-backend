# The media worker (workers/media.js): ffmpeg for videos, exiftool and
# heif-convert for the photos families download. On Railway its service sets
# RAILWAY_DOCKERFILE_PATH=workers/media.Dockerfile.
FROM node:24-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg libimage-exiftool-perl libheif-examples libheif-plugin-libde265 ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production PUPPETEER_SKIP_DOWNLOAD=true
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
USER node
CMD ["node", "workers/media.js"]
