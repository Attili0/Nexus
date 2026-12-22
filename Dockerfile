FROM node:24-alpine

RUN apk add --no-cache git

WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY templates ./templates
COPY tests ./tests

ENV NODE_ENV=test

CMD ["sh", "-c", "npm test && node tests/docker-simulation.mjs"]
