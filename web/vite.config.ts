import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// npm run dev : interface sur :5173, API relayée vers le serveur Rust (cargo run, :8077)
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://127.0.0.1:8077' } },
});
