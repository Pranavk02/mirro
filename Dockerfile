# One image for every service. The default command runs them all; docker-compose.yml runs one per container.
FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npx tsc && npx vite build web

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist dist
COPY server server
COPY shared shared
COPY scripts scripts
USER node
EXPOSE 3000
CMD ["node", "scripts/stack.ts"]
