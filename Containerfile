FROM docker.io/library/node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS dependencies
WORKDIR /app
COPY package*.json ./

FROM dependencies AS development
RUN npm ci
COPY tsconfig.json biome.json ./
COPY src/ src/
COPY test/ test/

FROM development AS build
RUN npm run build

FROM dependencies AS production-dependencies
RUN npm ci --omit=dev

FROM docker.io/library/node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist/src/ ./dist/src/
COPY --from=production-dependencies /app/node_modules/ ./node_modules/
COPY package.json ./
USER node
EXPOSE 8080
CMD ["node", "dist/src/main.js"]
