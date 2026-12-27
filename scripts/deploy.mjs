import { access, copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targetDir = path.join(root, ".obsidian", "plugins", "visual-vault-browser");

// Sources are relative to the repository root; every file keeps its basename
// in the plugin folder (dist/main.js -> <plugin>/main.js).
const files = [
  ["manifest.json", true],
  ["styles.css", true],
  ["dist/main.js", true],
  ["versions.json", false],
];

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
  console.log(`deployed ${relativePath} -> ${path.relative(root, destination)}`);
}
