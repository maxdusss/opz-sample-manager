/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Isolation cross-origin : ONNX Runtime Web en a besoin pour ses fils WebAssembly (séparation de pistes).
// « credentialless » garde les polices Google et le CDN d'ONNX utilisables.
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5180, open: true, headers },
  preview: { headers },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  // Les tests attendent les textes en français, quelle que soit la langue de la machine.
  test: { setupFiles: ['tests/setup.ts'] },
});
