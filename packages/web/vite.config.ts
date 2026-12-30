import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // The server only allows files of its own, so nothing may be written into the page itself.
  build: {
    assetsInlineLimit: 0,
    // The first versions that know light-dark(). For older ones, the build would replace it with
    // something that extensions for dark pages can't read, and buttons would become invisible.
    cssTarget: ['chrome123', 'edge123', 'firefox120', 'safari17.5'],
  },
  // `npm run dev` shows changes at once. It needs `unwind serve` running next to it.
  server: { proxy: { '/api': 'http://127.0.0.1:4680' } },
});
