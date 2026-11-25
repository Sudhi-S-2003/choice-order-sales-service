FROM node:26-alpine AS builder

RUN apk add --no-cache openssl

# P9: the process runs in UTC; the code never reads the machine's zone, it names the business zone (BUSINESS_TIME_ZONE)
ENV TZ=UTC

WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma/

RUN npm ci

COPY . .

RUN npx prisma generate
RUN npm run build

FROM node:26-alpine AS runner

RUN apk add --no-cache openssl

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4003
ENV TZ=UTC

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/scripts ./scripts
# prisma/seed.ts runs on ts-node and imports from src
COPY --from=builder /app/src ./src
COPY --from=builder /app/tsconfig.json ./

# Not root. storage/ is the one place a service writes, and a mounted volume replaces it
RUN mkdir -p /app/storage && chown node:node /app/storage
USER node
# The release this image is (the tag, from the publish workflow); every log line carries it
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}

EXPOSE 4003

CMD ["node", "dist/main.js"]
