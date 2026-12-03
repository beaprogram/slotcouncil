FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY app.mjs index.html schema.sql supabase-root-2021-ca.crt ./
USER node
ENV HOST=0.0.0.0
EXPOSE 8762
CMD ["node", "app.mjs"]
