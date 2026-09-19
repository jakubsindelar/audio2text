import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// Dev: Vite dev server s proxy na FastAPI (uvicorn na :8000).
// Produkce: build (dist/) servíruje přímo FastAPI.
export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['apple-touch-icon.png'],
      manifest: {
        name: 'audio2text',
        short_name: 'audio2text',
        description: 'Přepis a korektura audio nahrávek',
        lang: 'cs',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#ffffff',
        theme_color: '#4f46e5',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'pwa-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // offline navigace vrátí appku; API/auth se nesmí fallbackovat na index.html
        navigateFallback: 'index.html',
        navigateFallbackDenylist: [/^\/api/, /^\/auth/],
        runtimeCaching: [
          {
            // offline přehrávání: celé audio se cachne při explicitním stažení,
            // Range/seek pak obslouží RangeRequestsPlugin (rangeRequests: true)
            urlPattern: /\/api\/records\/\d+\/audio/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'audio-offline',
              rangeRequests: true,
              cacheableResponse: { statuses: [200] },
              expiration: {
                maxEntries: 12,
                maxAgeSeconds: 60 * 60 * 24 * 90,
              },
            },
          },
          {
            // seznam záznamů — offline z cache
            urlPattern: /\/api\/records(\?.*)?$/,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-records-list',
              networkTimeoutSeconds: 5,
              cacheableResponse: { statuses: [200] },
              expiration: { maxEntries: 50 },
            },
          },
          {
            // detail záznamu — offline z cache
            urlPattern: /\/api\/records\/\d+$/,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-record-detail',
              networkTimeoutSeconds: 5,
              cacheableResponse: { statuses: [200] },
              expiration: { maxEntries: 100 },
            },
          },
        ],
      },
    }),
  ],
  server: {
    proxy: {
      '/api': 'http://localhost:8000',
      '/auth': 'http://localhost:8000',
    },
  },
})
