FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

# Northflank будет использовать порт из переменной PORT, но по умолчанию 3000
ENV PORT=3000
EXPOSE 3000

CMD ["npm", "start"]