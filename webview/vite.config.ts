import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// The IDE hosts load one self-contained index.html (JS + CSS inlined), so there
// are no relative asset URLs to serve from inside JCEF or a VS Code webview.
export default defineConfig({
  plugins: [viteSingleFile()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
