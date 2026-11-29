import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const gateway = env.MARVIS_GATEWAY_URL || 'http://127.0.0.1:8787';

  return {
    plugins: [react()],
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: gateway,
          changeOrigin: false,
        },
      },
    },
    build: {
      outDir: 'dist',
    },
  };
});
