import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// The user-facing workbench talks to the product API only. It never carries the
// development token, so Inspector queries are not reachable from this origin.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL("../..", import.meta.url)), "MOTE_");
  return {
    plugins: [react()],
    server: {
      host: "127.0.0.1",
      proxy: {
        "/api": {
          target: env.MOTE_API_PROXY_TARGET || "http://127.0.0.1:8787",
          changeOrigin: false,
          configure(proxy) {
            proxy.on("proxyReq", (request) => {
              if (env.MOTE_API_TOKEN) request.setHeader("x-mote-api-token", env.MOTE_API_TOKEN);
            });
          },
        },
      },
    },
  };
});
