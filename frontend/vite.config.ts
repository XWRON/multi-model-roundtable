import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

// 契约目录在仓库根（frontend/ 的上一级）。这里只做「指向」，不复制、不改写：
// contract/contract.json 与 contract/roundtable.types.ts 受 freeze.json 守卫。
const contractDir = path.resolve(here, '..', 'contract');

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@contract': contractDir,
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    fs: {
      // 允许读取仓库根下的 contract/（类型与 fixtures 都是只读引用）
      allow: [here, contractDir],
      deny: ['.env', '.env.*', '*.{crt,pem,key,pfx,p12}', '**/.git/**', '**/.workbuddy/**', '**/out/**'],
    },
    // 契约里的 Base URL 是 http://127.0.0.1:8788 且服务端不带 CORS 头，
    // 所以开发期用同源代理；前端代码里只写相对路径 /api/...
    proxy: {
      '/api': {
        target: process.env.ROUNDTABLE_API ?? 'http://127.0.0.1:8788',
        changeOrigin: false,
      },
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
