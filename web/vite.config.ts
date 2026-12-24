import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  build: { target: 'es2022' },
  // The FHE library ships WebAssembly and workers that Vite must not pre-bundle.
  optimizeDeps: { exclude: ['@fhevm/sdk'] },
});
