FROM node:24.22.1-bookworm-slim AS dependencies
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts

FROM dependencies AS source
COPY tsconfig.json ./
COPY src ./src
COPY web ./web

FROM source AS build
RUN npm run build

FROM source AS test
COPY test ./test
RUN npm run build
COPY .env.example ./
COPY docs/shared-memory-policy.md ./docs/shared-memory-policy.md
COPY scripts ./scripts
COPY skills/shared-memory ./skills/shared-memory
COPY hooks ./hooks
COPY plugins ./plugins
COPY antigravity ./antigravity
CMD ["npm", "run", "test:integration"]

FROM dependencies AS production-deps
RUN npm prune --omit=dev --ignore-scripts

FROM node:24.22.1-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 MODEL_CACHE=/models
COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist/src ./dist/src
COPY --from=build --chown=node:node /app/dist/web ./dist/web
COPY package.json ./
COPY docs/shared-memory-policy.md ./docs/shared-memory-policy.md
COPY src/schema ./src/schema
RUN mkdir /models && chown node:node /models
USER node
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
