import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Vite dev server on :5173. Any request to /api is forwarded to the FastAPI backend on :8000,
// so the React code can just call fetch('/api/...') without worrying about ports or CORS.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8000',
    },
  },
})
