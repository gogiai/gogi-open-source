FROM node:20-slim
WORKDIR /app
COPY package*.json ./
COPY webview-ui/package*.json ./webview-ui/
RUN npm install && chmod +x webview-ui/node_modules/.bin/vite
COPY . .
EXPOSE 5173
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]