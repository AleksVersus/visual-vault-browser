import esbuild from "esbuild";
import process from "node:process";

const production = process.argv[2] === "production";

// Bundle the RAR worker (with the unrar WASM inlined) first. Its source is
// embedded into the main bundle and started from a Blob URL at runtime, so the
// plugin stays a single main.js file with no extra assets to deploy.
// Restart `npm run dev` after editing the worker or RAR reader.
const workerBuild = await esbuild.build({
  entryPoints: ["utils/rarWorker.ts"],
  bundle: true,
  format: "iife",
  target: "es2018",
  platform: "browser",
  loader: { ".wasm": "dataurl" },
  minify: production,
  write: false,
  logLevel: "warning",
});
const rarWorkerSource = workerBuild.outputFiles[0].text;

const context = await esbuild.context({
  entryPoints: ["main.ts"],
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/*",
    "@lezer/*",
    "style-mod",
    "w3c-keyname",
  ],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  loader: { ".wasm": "dataurl" },
  define: {
    __RAR_WORKER_SOURCE__: JSON.stringify(rarWorkerSource),
  },
  outfile: "dist/main.js",
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
  console.log("Watching for changes...");
}
