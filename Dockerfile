FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY tunes ./tunes
ENV NODE_ENV=production
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=2s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "src/server.js"]
