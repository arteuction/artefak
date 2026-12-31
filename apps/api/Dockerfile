# ── Everything that is needed to build, and to change the database ───────────
FROM node:22-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
# Dev dependencies are needed to build. --legacy-peer-deps: same as CI.
RUN npm ci --legacy-peer-deps

COPY . .

# prisma generate only reads the schema, but prisma.config needs a URL to load.
RUN DATABASE_URL=mysql://build:build@localhost:3306/build npx prisma generate
RUN npm run build

# docker build --target migrate: creates or updates the tables of DATABASE_URL, loads the places if there are none, then ends.
FROM build AS migrate
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/commands/load-places.js"]

FROM build AS production-modules
RUN npm prune --omit=dev --legacy-peer-deps

# ── Runtime stage ─────────────────────────────────────────────────────────────
FROM node:22-alpine AS runtime

WORKDIR /app

RUN addgroup -S nestjs && adduser -S nestjs -G nestjs

COPY --from=production-modules --chown=nestjs:nestjs /app/dist ./dist
COPY --from=production-modules --chown=nestjs:nestjs /app/node_modules ./node_modules
COPY --from=production-modules --chown=nestjs:nestjs /app/prisma ./prisma
COPY --from=production-modules --chown=nestjs:nestjs /app/data ./data
COPY --from=production-modules --chown=nestjs:nestjs /app/package.json ./package.json

USER nestjs

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

# 127.0.0.1, because localhost is ::1 here and the API listens on IPv4.
HEALTHCHECK --interval=10s --timeout=5s --retries=3 --start-period=60s \
  CMD wget -qO- http://127.0.0.1:3000/api/v1/health || exit 1

CMD ["node", "dist/main.js"]
