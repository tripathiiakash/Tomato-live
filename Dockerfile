FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN apt-get update && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/* \
    && npm ci --omit=dev --ignore-scripts && mkdir /data && chown node:node /data
COPY *.js ./
ENV DB=/data/tomato.db
EXPOSE 3000
# A mounted volume can replace the image directory with a root-owned one.
# Initialize only the mount directory, then execute the API as the node user.
CMD ["sh","-ec","chown node:node /data; chmod 0700 /data; exec gosu node node server.js"]
