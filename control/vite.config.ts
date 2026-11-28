import { defineConfig } from "vitest/config";

// No React plugin: Vite's built-in transform handles TSX (automatic runtime).
export default defineConfig({
  root: "src/web",
  oxc: { jsx: { runtime: "automatic" } },
  build: { outDir: "../../dist/web", emptyOutDir: true },
  // In dev, the API runs separately (npm run dev:server) on 8091.
  server: {
    host: "127.0.0.1", port: 5180, strictPort: true,
    proxy: { "/api": "http://127.0.0.1:8091", "/auth": "http://127.0.0.1:8091" },
  },
  preview: { host: "127.0.0.1", port: 5181 },
  test: { root: ".", include: ["test/**/*.test.ts"] },
});
