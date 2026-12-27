import { access, copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targetDir = path.join(root, "build");

// Release assets for a GitHub release. Every file keeps its release basename
// in build/ (dist/main.js -> build/main.js).
const files = [
  ["manifest.json", true],
  ["styles.css", true],
  ["dist/main.js", true],
  ["versions.json", false],
];

await rm(targetDir, { recursive: true, force: true });
await mkdir(targetDir, { recursive: true });

for (const [relativePath, required] of files) {
  const source = path.join(root, relativePath);
  try {
    await access(source);
  } catch {
    if (!required) continue;
    throw new Error(`Missing ${relativePath}. Run "npm run build" first.`);
  }
  const destination = path.join(targetDir, path.basename(relativePath));
  await copyFile(source, destination);
  console.log(`release asset ${relativePath} -> ${path.relative(root, destination)}`);
}
