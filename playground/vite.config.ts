import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const useLocalSource = process.env.USE_LOCAL_SOURCE !== 'false';

export default defineConfig({
  // 两处部署：EdgeOne 挂在域名根路径（不设变量），GitHub Pages 挂在 /kline-charts-react/
  base: process.env.PAGES_BASE || '/',
  plugins: [react()],
  resolve: {
    alias: useLocalSource
      ? {
          'kline-charts-react': path.resolve(__dirname, '../src/index.ts'),
          '@': path.resolve(__dirname, '../src'),
        }
      : {},
  },
  server: {
    port: 3000,
    fs: {
      allow: ['..'],
    },
    // 无需代理：stock-sdk v2 的数据端点（eastmoney/xueqiu 等）支持浏览器直连，
    // dev 与生产部署（GitHub Pages）走同一直连路径
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
