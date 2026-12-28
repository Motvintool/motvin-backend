# Build stage
FROM node:20-alpine AS builder

WORKDIR /app

# Copy package files
COPY package.json ./
COPY tsconfig*.json ./
COPY nest-cli.json ./

# Install dependencies
RUN npm install

# Copy source
COPY src/ ./src/

# Build TypeScript
RUN npm run build

# Production stage
FROM node:20-alpine

WORKDIR /app

# Copy package files
COPY package.json  ./

# Install production dependencies only
RUN npm install --production && npm cache clean --force

# Copy built app from builder
COPY --from=builder /app/dist ./dist

# Copy icon data (pre-built locally)
COPY data/ ./data/

# The library admin's settings (Week's new apps, Latest / Updated days) are saved
# here, outside ./data, which every deploy rebuilds from git. Mount a persistent
# volume at /app/state so they survive redeploys.
ENV INSPIRATIONS_SETTINGS_FILE=/app/state/settings.json
# Motvin Studio's Google Drive connections (encrypted refresh tokens), on the same volume.
ENV STUDIO_DRIVE_FILE=/app/state/studio-drive.json

# Expose port
EXPOSE 5000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})"

# Run app
CMD ["node", "dist/main.js"]
