
FROM ghcr.io/puppeteer/puppeteer:25.17.0

USER root
WORKDIR /app

COPY package*.json ./

RUN npm install

COPY . .

ENV PORT=3000

EXPOSE 3000

CMD ["npm", "start"]
