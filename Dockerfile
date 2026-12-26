FROM node:20-slim

# Install fonts for crisp SVG -> WebP (.brat sticker) rendering & ffmpeg for media
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fontconfig \
    fonts-dejavu-core \
    fonts-liberation \
    ffmpeg \
    && fc-cache -fv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install dependencies first for faster layer caching
COPY package*.json ./
RUN npm install --omit=dev

# Copy bot source code
COPY . .

# Create persistent directories
RUN mkdir -p auth_info data tmp

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["npm", "start"]
