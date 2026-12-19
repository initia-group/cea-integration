import { defineConfig } from 'vite';

// Used by the reference backend, which serves the frontend in Vite middleware
// mode on its own origin (src/server/main.ts). There is no production build.
export default defineConfig({
  oxc: {
    jsx: {
      runtime: 'automatic',
    },
  },
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
});
