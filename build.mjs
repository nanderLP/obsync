import { build } from "esbuild"
import { createHash } from "node:crypto"
import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises"
await mkdir("dist/obsync", { recursive: true })
await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: ["es2020", "safari15"],
  external: ["obsidian", "fs/promises"],
  outfile: "dist/obsync/main.js",
})
await copyFile("styles.css", "dist/obsync/styles.css")
await copyFile("node_modules/diff/LICENSE", "dist/obsync/diff-LICENSE.txt")

// Bind the distributable's version to its two runtime files.
const dir = "dist/obsync/"
const info = JSON.parse(await readFile("manifest.json", "utf8"))
const files = await Promise.all(["main.js", "styles.css"].map((name) => readFile(dir + name, "utf8")))
info.obsyncBuild = createHash("sha256")
  .update(JSON.stringify([info.version, ...files]))
  .digest("hex")
await writeFile(dir + "manifest.json", JSON.stringify(info, null, 2) + "\n")
