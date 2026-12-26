# Static build with public runtime configuration supplied at container startup.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
# Runtime images do not get development .env files or identity credentials.
RUN test ! -f .env && test ! -f .env.local

FROM nginx:alpine
# Make JSON-safe public configuration without shell/JavaScript interpolation.
RUN apk add --no-cache nodejs
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
COPY docker-entrypoint.sh /usr/local/bin/ticketing-web
RUN chmod 0555 /usr/local/bin/ticketing-web
EXPOSE 80
ENTRYPOINT ["/usr/local/bin/ticketing-web"]
