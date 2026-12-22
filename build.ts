import { copyFileSync, mkdirSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { build, type InlineConfig } from "vite";

const node = (entry: string, format: "es" | "cjs", fileName: string): InlineConfig => ({
  configFile: false,
  logLevel: "warn",
  ssr: { noExternal: true, external: ["electron", "node-pty"] },
  build: { ssr: entry, outDir: "dist/main", emptyOutDir: false, target: "node24", minify: false, rollupOptions: { output: { format, entryFileNames: fileName, codeSplitting: false } } },
});

mkdirSync("dist/main", { recursive: true });
copyFileSync("src/platform/srt.mjs", "dist/main/srt.mjs");
await Promise.all([
  build(node("src/main/main.ts", "es", "main.js")),
  build(node("src/main/preload.ts", "cjs", "preload.cjs")),
  build({ configFile: false, logLevel: "warn", root: "src/ui", base: "./", plugins: [react()], build: { outDir: "../../dist/ui", emptyOutDir: true, chunkSizeWarningLimit: 1500 } }),
]);
