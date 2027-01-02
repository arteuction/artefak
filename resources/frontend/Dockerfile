# The website for the NestJS API: static files, and a web server that passes /api and /socket.io on.
FROM node:22-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

COPY . .

# These are built into the files that every visitor gets. The build refuses a secret key of Stripe.
ARG VITE_STRIPE_KEY=
ARG VITE_STORAGE_URL=
RUN VITE_STRIPE_KEY="$VITE_STRIPE_KEY" VITE_STORAGE_URL="$VITE_STORAGE_URL" npm run build

FROM caddy:2-alpine

COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
