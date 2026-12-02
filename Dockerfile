FROM node:20-bookworm-slim

WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
COPY assets ./assets

RUN npm run build

ENV NODE_ENV=production

CMD ["node", "dist/index.js"]
