FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY server.js ./
COPY .env.example ./

ENV PORT=3000

CMD ["node", "server.js"]
