import { defineConfig } from 'vite';
export default defineConfig({
  root: 'remote-ui/client',
  base: '/remote/',
  build: { outDir: '../../dist/remote/client', emptyOutDir: true, target: 'es2022' },
});
