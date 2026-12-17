import { build } from "esbuild"
import { mkdir, copyFile } from "node:fs/promises"
await mkdir("dist/obsync", { recursive: true })
await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: ["es2020", "safari15"],
  external: ["obsidian"],
  outfile: "dist/obsync/main.js",
})
for (const name of ["manifest.json", "styles.css"]) await copyFile(name, "dist/obsync/" + name)
await copyFile("node_modules/diff/LICENSE", "dist/obsync/diff-LICENSE.txt")
