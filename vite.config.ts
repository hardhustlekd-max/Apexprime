import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

function suppressHmrClientErrorsPlugin(): Plugin {
  return {
    name: 'suppress-hmr-client-errors',
    enforce: 'post',
    transform(code: string, id: string) {
      if (id.includes('@vite/client') || id.includes('vite/dist/client/client.mjs')) {
        let next = code
          .replace(/reject\(new Error\("WebSocket closed without opened\."\)\);/g, 'resolve();')
          .replace(/throw e;/g, 'return;');
        if (process.env.DISABLE_HMR === 'true') {
          next = next
            .replace(
              'async connect({ onMessage, onDisconnection }) {',
              'async connect() { return;'
            )
            .replace('ws.send(JSON.stringify(data));', 'ws?.send(JSON.stringify(data));')
            .replace('const socket = new WebSocket(socketUrl, "vite-ping");', 'return false;');
        }
        return {
          code: next,
          map: null,
        };
      }
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [
      suppressHmrClientErrorsPlugin(),
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: [
          'logo.svg',
          'pwa-192x192.png',
          'pwa-512x512.png',
          'pwa-maskable-512x512.png',
          'apple-touch-icon.png',
        ],
        manifest: {
          name: 'Football Betting Tips (FREE): Today & This Weekend',
          short_name: 'ApexTips',
          description:
            'Football Betting Tips (FREE): Today & This Weekend - Implementation-ready, token-driven predictions, accumulators, and football analytics dashboard.',
          theme_color: '#060a08',
          background_color: '#060a08',
          display: 'standalone',
          scope: '/',
          start_url: '/',
          orientation: 'any',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          globIgnores: ['**/assets/aistudio/**'],
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
          navigateFallback: 'index.html',
          navigateFallbackDenylist: [/^\/api\//],
          runtimeCaching: [
            {
              urlPattern: ({ url }) => url.pathname.startsWith('/api/'),
              handler: 'NetworkOnly',
            },
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'google-fonts-stylesheets',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-webfonts',
                expiration: {
                  maxEntries: 20,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
        },
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
      dedupe: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
    },
    optimizeDeps: {
      entries: ['index.html', 'src/main.tsx', 'src/App.tsx'],
      holdUntilCrawlEnd: true,
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'lucide-react',
        'html-to-image',
        'better-auth/client',
        'better-auth/client/plugins',
        'workbox-window',
      ],
    },
    build: {
      rollupOptions: {
        external: ['playwright'],
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return;
            if (id.includes('lucide-react')) return 'vendor-icons';
            if (id.includes('motion') || id.includes('framer-motion')) return 'vendor-motion';
            if (id.includes('html-to-image')) return 'vendor-image-export';
            if (id.includes('react-dom') || id.includes('/react/')) return 'vendor-react';
          },
        },
      },
    },
    server: {
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      ws: process.env.DISABLE_HMR === 'true' ? (false as const) : undefined,
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
