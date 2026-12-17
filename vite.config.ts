/// <reference types="vitest/config" />
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react-swc'

// Admin UI is embedded and served under an arbitrary path prefix, so all asset
// URLs must be relative — mirrors the old CRA `homepage: "./"`.
export default defineConfig({
  base: './',
  plugins: [react()],
  // Resolve bare imports against tsconfig `baseUrl: src` (e.g. `components/...`).
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    port: 3000,
    open: true,
    proxy: {
      // Admin API — 例如 /admin/auth -> http://localhost:8000/admin/auth
      '/admin': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
      // WebSocket 实时连接
      '/connection': {
        target: 'http://localhost:8000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    // Keep the CRA output location so downstream statik generation is unchanged.
    outDir: 'dist',
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/setupTests.ts',
    css: true,
  },
})
