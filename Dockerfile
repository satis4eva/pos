FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY server server
COPY shared shared
COPY public public
COPY migrations migrations
COPY scripts scripts
USER node
EXPOSE 3000
CMD ["node", "server/index.js"]
