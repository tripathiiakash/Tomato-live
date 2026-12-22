FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir /data && chown node:node /data
COPY *.js ./
ENV DB=/data/tomato.db
USER node
EXPOSE 3000
CMD ["node","server.js"]
