import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { relayPlugin } from './server/relay';

// HTTPS (self-signed) so phones on the same Wi-Fi can use the live camera.
// Set SHEETREEL_HTTP=1 to serve plain http instead.
const https = process.env.SHEETREEL_HTTP !== '1';

// BASE_PATH is set by the GitHub Pages workflow (the site lives at /sheetreel/).
export default defineConfig({
  base: process.env.BASE_PATH || '/',
  plugins: [relayPlugin(), ...(https ? [basicSsl({ name: 'sheetreel' })] : [])],
  server: { host: true },
  preview: { host: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  worker: { format: 'es' },
});
