# streamlab TypeScript backend. One image: the command picks the process.
#   api     node dist/server.js        (default)
#   worker  node dist/worker/main.js
# The worker shells out to ffmpeg, so the image carries it (a few tens of MB).
# Build context is the streamlab/ folder (the migrations in db/ ship in the image):
#   docker build -f backends/ts/Dockerfile -t streamlab-backend .
FROM node:22.22-alpine3.24 AS build
WORKDIR /app/backends/ts
COPY backends/ts/package.json backends/ts/package-lock.json ./
RUN npm ci
COPY backends/ts/tsconfig.json backends/ts/tsconfig.build.json ./
COPY backends/ts/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22.22-alpine3.24
RUN apk add --no-cache ffmpeg
ENV NODE_ENV=production
WORKDIR /app/backends/ts
COPY --from=build /app/backends/ts/node_modules ./node_modules
COPY --from=build /app/backends/ts/dist ./dist
COPY backends/ts/package.json ./
COPY db /app/db
USER node
EXPOSE 8080
CMD ["node", "dist/server.js"]
