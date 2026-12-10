FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8080 1883 8883
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
