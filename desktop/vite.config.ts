import { defineConfig } from "vite";

// Tauri serves the built UI itself; the dev server must use a fixed port (see tauri.conf.json).
export default defineConfig({
    clearScreen: false,
    server: { port: 5173, strictPort: true },
    build: { target: "es2022", outDir: "dist" },
});
