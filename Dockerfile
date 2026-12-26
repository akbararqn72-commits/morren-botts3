FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fontconfig \
    fonts-dejavu-core \
    fonts-liberation \
    ffmpeg \
    git \
    && fc-cache -fv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

RUN mkdir -p src/commands public \
    && mv -f bot.js brat.js menu.js registry.js store.js src/ \
    && mv -f main.js minecraft.js sticker_fun.js game.js tools.js group.js owner.js src/commands/ \
    && mv -f index.html public/

RUN mkdir -p auth_info data tmp

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["npm", "start"]
