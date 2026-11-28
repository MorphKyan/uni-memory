FROM node:24.22.1-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
ENV ONNXRUNTIME_NODE_INSTALL=skip ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
COPY web ./web
COPY docs/shared-memory-policy.md ./docs/shared-memory-policy.md
RUN npm run build

FROM build AS test
COPY scripts ./scripts
COPY skills/shared-memory ./skills/shared-memory
COPY hooks ./hooks
COPY plugins ./plugins
COPY antigravity ./antigravity
CMD ["npm", "run", "test:integration"]

FROM build AS production-deps
RUN npm prune --omit=dev

FROM node:24.22.1-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 MODEL_CACHE=/models
COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist/src ./dist/src
COPY --from=build --chown=node:node /app/dist/web ./dist/web
COPY package.json ./
COPY --from=build /app/docs/shared-memory-policy.md ./docs/shared-memory-policy.md
COPY --from=build /app/src/schema ./src/schema
RUN mkdir /models && chown node:node /models
USER node
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
