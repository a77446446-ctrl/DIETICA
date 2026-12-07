FROM node:22.23-alpine3.21 AS build
WORKDIR /app
COPY package*.json ./
RUN npm install --no-audit --no-fund
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
COPY public ./public
RUN npm run build

FROM node:22.23-alpine3.21
WORKDIR /app
RUN addgroup -g 1001 -S dietica && adduser -u 1001 -S dietica -G dietica
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/src/lib/ ./src/lib/
COPY --from=build /app/src/data/ ./src/data/
COPY server ./server
COPY data/catalog.json ./catalog/catalog.json
RUN chown -R dietica:dietica /app
USER 1001:1001
ENV PORT=3001
ENV HOST=0.0.0.0
EXPOSE 3001
CMD ["node", "server/index.mjs"]
