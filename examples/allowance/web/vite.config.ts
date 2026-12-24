import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The demo page is static: it is built into the project site and served by GitHub Pages.
export default defineConfig({
  root: here("."),
  base: "./",
  resolve: {
    // The SDK's RPC client and two of its sinks import Node built-ins the browser page never calls.
    alias: [{ find: /^node:(net|fs|crypto)$/, replacement: here("./node-shim.ts") }],
  },
  define: { global: "globalThis" },
  build: {
    outDir: here("../../../site/demo"),
    emptyOutDir: true,
    target: "es2022",
    chunkSizeWarningLimit: 2000,
    rollupOptions: { input: { passkey: here("index.html"), wallet: here("wallet/index.html") } },
  },
});
