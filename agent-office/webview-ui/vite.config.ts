import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import * as fs from 'fs';
import * as path from 'path';
import type { Plugin } from 'vite';
import { defineConfig } from 'vite';

import { buildAssetIndex, buildFurnitureCatalog } from '../core/src/assets/build.ts';
import {
  decodeAllCarpets,
  decodeAllCharacters,
  decodeAllFloors,
  decodeAllFurniture,
  decodeAllWalls,
} from '../core/src/assets/loader.ts';

interface DecodedCache {
  characters: ReturnType<typeof decodeAllCharacters> | null;
  floors: ReturnType<typeof decodeAllFloors> | null;
  walls: ReturnType<typeof decodeAllWalls> | null;
  carpets: ReturnType<typeof decodeAllCarpets> | null;
  furniture: ReturnType<typeof decodeAllFurniture> | null;
}

function browserMockAssetsPlugin(): Plugin {
  const assetsDir = path.resolve(__dirname, 'public/assets');
  let distAssetsDir = path.resolve(__dirname, '../dist/webview/assets');

  const cache: DecodedCache = {
    characters: null,
    floors: null,
    walls: null,
    carpets: null,
    furniture: null,
  };

  function clearCache(): void {
    cache.characters = null;
    cache.floors = null;
    cache.walls = null;
    cache.carpets = null;
    cache.furniture = null;
  }

  return {
    name: 'browser-mock-assets',
    configResolved(config) {
      distAssetsDir = path.resolve(config.root, config.build.outDir, 'assets');
    },
    configureServer(server) {
      const base = server.config.base.replace(/\/$/, '');

      server.middlewares.use(`${base}/assets/furniture-catalog.json`, (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(buildFurnitureCatalog(assetsDir)));
      });
      server.middlewares.use(`${base}/assets/asset-index.json`, (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(buildAssetIndex(assetsDir)));
      });

      server.middlewares.use(`${base}/assets/decoded/characters.json`, (_req, res) => {
        cache.characters ??= decodeAllCharacters(assetsDir);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(cache.characters));
      });
      server.middlewares.use(`${base}/assets/decoded/floors.json`, (_req, res) => {
        cache.floors ??= decodeAllFloors(assetsDir);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(cache.floors));
      });
      server.middlewares.use(`${base}/assets/decoded/walls.json`, (_req, res) => {
        cache.walls ??= decodeAllWalls(assetsDir);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(cache.walls));
      });
      server.middlewares.use(`${base}/assets/decoded/carpets.json`, (_req, res) => {
        cache.carpets ??= decodeAllCarpets(assetsDir);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(cache.carpets));
      });
      server.middlewares.use(`${base}/assets/decoded/furniture.json`, (_req, res) => {
        cache.furniture ??= decodeAllFurniture(assetsDir, buildFurnitureCatalog(assetsDir));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(cache.furniture));
      });

      server.watcher.add(assetsDir);
      server.watcher.on('change', (file) => {
        if (file.startsWith(assetsDir)) {
          console.log(`[browser-mock-assets] Asset changed: ${path.relative(assetsDir, file)}`);
          clearCache();
          server.ws.send({ type: 'full-reload' });
        }
      });
    },
    closeBundle() {
      fs.mkdirSync(distAssetsDir, { recursive: true });
      const catalog = buildFurnitureCatalog(assetsDir);
      fs.writeFileSync(path.join(distAssetsDir, 'furniture-catalog.json'), JSON.stringify(catalog));
      fs.writeFileSync(
        path.join(distAssetsDir, 'asset-index.json'),
        JSON.stringify(buildAssetIndex(assetsDir)),
      );
    },
  };
}

function agentProxyPlugin(): Plugin {
  return {
    name: 'agent-proxy',
    configureServer(server) {
      server.middlewares.use('/agent-proxy', async (req, res) => {
        try {
          const urlObj = new URL(req.url || '', 'http://localhost')
          const targetUrl = urlObj.searchParams.get('url')
          if (!targetUrl) {
            res.statusCode = 400
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ error: 'Missing target url parameter' }))
            return
          }

          const headers: Record<string, string> = {
            Accept: 'application/json, text/plain, */*',
          }
          if (req.headers['content-type']) {
            headers['Content-Type'] = req.headers['content-type'] as string
          }

          let bodyData: Buffer | undefined = undefined
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            const chunks: Buffer[] = []
            for await (const chunk of req) {
              chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
            }
            if (chunks.length > 0) {
              bodyData = Buffer.concat(chunks)
            }
          }

          const response = await fetch(targetUrl, {
            method: req.method,
            headers,
            body: bodyData,
          })

          res.statusCode = response.status
          res.setHeader('Content-Type', response.headers.get('content-type') || 'application/json')
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', '*')

          const text = await response.text()
          res.end(text)
        } catch (err: any) {
          res.statusCode = 502
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.end(JSON.stringify({ error: err.message || 'Proxy error' }))
        }
      })
    },
  }
}

export default defineConfig({
  plugins: [tailwindcss(), react(), browserMockAssetsPlugin(), agentProxyPlugin()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    allowedHosts: ['.ts.net', '.azurecontainerapps.io'],
    proxy: {
      '/llm/anthropic': {
        target: 'https://api.anthropic.com',
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/llm\/anthropic/, ''),
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            proxyReq.removeHeader('origin')
            proxyReq.removeHeader('referer')
            proxyReq.setHeader('anthropic-dangerous-direct-browser-access', 'true')
          })
        },
      },
      '/llm/openai': {
        target: 'https://api.openai.com',
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/llm\/openai/, ''),
      },
      '/llm/google': {
        target: 'https://generativelanguage.googleapis.com',
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/llm\/google/, ''),
      },
      '/gogi': {
        target: 'https://api.gogi.ai',
        changeOrigin: true,
        rewrite: (requestPath) => requestPath.replace(/^\/gogi/, ''),
      },
    },
  },
  build: {
    outDir: '../dist/webview',
    emptyOutDir: true,
  },
  base: './',
});