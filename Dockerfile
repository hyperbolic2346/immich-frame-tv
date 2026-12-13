# sharp's ready-made build cannot read HEIC, the format iPhones use, because of its
# license. So sharp is compiled here against Alpine's libvips, which can.
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base
WORKDIR /app

FROM base AS build
RUN apk add --no-cache build-base python3 vips-dev
COPY package.json package-lock.json ./
RUN npm ci --omit=optional --ignore-scripts \
  && npm run build --prefix node_modules/sharp \
  && rm -rf node_modules/sharp/src/build/Release/obj.target \
  && npm prune --omit=dev --omit=optional --ignore-scripts

FROM base AS app
RUN apk add --no-cache vips-cpp vips-heif \
  && mkdir /state && chown node:node /state
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production
USER node
ENTRYPOINT ["node", "/app/src/main.mjs"]
CMD ["run"]

# The same image plus the tests, so they cover the libraries that are shipped.
FROM app AS test
USER root
RUN apk add --no-cache openssl
COPY test ./test
USER node
ENV TEST_HEIC=1
ENTRYPOINT ["node", "--test", "test/run.test.mjs"]
CMD []

FROM app
