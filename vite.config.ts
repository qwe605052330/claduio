import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath, URL } from 'node:url';

// 单 package 仓库里的小技巧：用 root: 'web' 把 Vite 的根指到子目录，
// 但配置文件留在仓库根。outDir 指回到 pwa/dist，让 server/router.js 托管。
export default defineConfig({
  root: 'web',
  publicDir: 'public',
  base: '/',
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./web/src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // 把 /api/* 统一打到 node server
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
        ws: false,
      },
    },
  },
  build: {
    outDir: '../pwa/dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg'],
      devOptions: { enabled: false },     // dev 不注册 SW（默认就是 false，确认一下）
      manifest: {
        name: 'Claudio',
        short_name: 'Claudio',
        description: '你的私人 AI 电台',
        start_url: '/',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        background_color: '#0a0e0d',
        theme_color: '#0a0e0d',
        icons: [
          {
            src: '/icon-192.svg',
            sizes: '192x192',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
          {
            src: '/icon-512.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        // 不缓存 /api/* 的响应，DJ 的回答永远要"新鲜"
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/api/'),
            handler: 'NetworkOnly',
          },
        ],
      },
    }),
  ],
});
