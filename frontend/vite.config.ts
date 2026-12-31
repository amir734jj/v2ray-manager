import { fileURLToPath } from 'node:url';
import lodash from 'lodash';
import { defineConfig } from 'vite';
import { readGatewayPort } from '@v2ray-manager/gateway/config';

const gateway = `http://127.0.0.1:${readGatewayPort('GATEWAY_PORT')}`;

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  esbuild: {
    jsx: 'automatic',
    jsxImportSource: 'preact',
  },
  build: {
    outDir: fileURLToPath(new URL('../gateway/public', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: [
        fileURLToPath(new URL('./index.html', import.meta.url)),
        fileURLToPath(new URL('./access-notice.css', import.meta.url)),
      ],
      output: {
        assetFileNames: (asset) =>
          lodash.includes(asset.names, 'access-notice.css')
            ? 'assets/access-notice.css'
            : 'assets/[name]-[hash][extname]',
      },
    },
  },
  server: {
    host: '127.0.0.1',
    proxy: {
      '^/api(?:/|$)': gateway,
      '/socket.io': { target: gateway, ws: true },
    },
  },
});
