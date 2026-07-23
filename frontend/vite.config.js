import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Dev: Vite dev server s proxy na FastAPI (uvicorn na :8000).
// Produkce: build (dist/) servíruje přímo FastAPI.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://localhost:8000',
      '/auth': 'http://localhost:8000',
    },
  },
})
