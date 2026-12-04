# streamlab web (Next.js standalone output).
# API_URL is baked in at build time: Next serialises the /api/* rewrite into the build.
FROM node:22.22-alpine3.24 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG API_URL=http://api:8080
ENV API_URL=$API_URL NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:22.22-alpine3.24
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
# the first hop: replaces any client-supplied X-Forwarded-For (see the script)
COPY --from=build /app/scripts/overwrite-forwarded-for.cjs ./overwrite-forwarded-for.cjs
USER node
EXPOSE 3000
CMD ["node", "--require", "./overwrite-forwarded-for.cjs", "server.js"]
