FROM node:24-alpine
RUN mkdir /data && chown node:node /data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server/index.mjs server/events.mjs ./
USER node
ENV OBSYNC_DB=/data/obsync.sqlite HOST=0.0.0.0
EXPOSE 8787
CMD ["node", "/app/index.mjs"]
