import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

export default defineConfig({
  plugins: [solid()],
  resolve: {
    alias: [{ find: /^\.\/dompurify\/dompurify\.js$/, replacement: "dompurify" }],
  },
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
});
