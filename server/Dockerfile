# Образ с Chromium той же версии, что и playwright-core в package.json
FROM mcr.microsoft.com/playwright:v1.59.0-noble
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build
ENV NODE_ENV=production
CMD ["sh", "-c", "node dist/scripts/migrate.js && exec node dist/src/index.js"]
