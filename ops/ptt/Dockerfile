FROM node:24.22.3-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=1280
ENV NEXT_PUBLIC_SEJONG_BASE_PATH=/ptt
ENV NEXT_PUBLIC_SEJONG_PTT_HAIKU=1
RUN npm run build -- --webpack

FROM node:24.22.3-bookworm-slim AS web
WORKDIR /app
ARG SOURCE_REVISION
LABEL org.opencontainers.image.revision=$SOURCE_REVISION
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
ENV NEXT_PUBLIC_SEJONG_BASE_PATH=/ptt SEJONG_PTT_HAIKU=1
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/.next/static ./.next/static
USER node
CMD ["node", "server.js"]
