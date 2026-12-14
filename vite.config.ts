import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri expects a fixed dev port and the built files in ../dist
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  // Never watch the Rust build dirs: Vite has no reason to watch `target/`, and watching
  // it collides with a concurrent `cargo build/test` (Windows EBUSY on the locked crate
  // binary), which crashed the dev server and connection-refused the whole e2e run (ux-004).
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/target/**", "**/src-tauri/target/**"] } },
  build: { target: "es2021", outDir: "dist", emptyOutDir: true },
});
