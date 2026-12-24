import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset paths, so the build works under /last-pot/ on GitHub Pages and on any other host.
  base: './',
  plugins: [react()],
  build: { target: 'es2022' },
  // The FHE library ships WebAssembly and workers that Vite must not pre-bundle.
  optimizeDeps: { exclude: ['@fhevm/sdk'] },
});
