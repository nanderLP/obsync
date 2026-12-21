import { decode, utf, type Bytes } from "./crypto"
import { canonical, check, validPath, validate, type FileRef } from "./model"
import { serialize, type Value } from "./json-merge"

export const categories = {
  plugins: "Installed community plugins",
  enabled: "Enabled community plugins",
  data: "Community plugin settings",
  general: "General settings",
  hotkeys: "Hotkeys",
  appearance: "Appearance",
  core: "Core plugins and settings",
  themes: "Themes",
  snippets: "CSS snippets",
}
export type Category = keyof typeof categories
export type Preferences = {
  enabled: boolean
  disabled: Category[]
  excluded: string[]
  approveCode: boolean
}
export const defaults = (): Preferences => ({
  enabled: false,
  disabled: [],
  excluded: [],
  approveCode: false,
})
export type ConfigFile = FileRef & { version?: string; desktop?: boolean; minimum?: string }
export type ConfigChange = { path: string; file: ConfigFile | null }

export const coreFiles = [
  "core-plugins.json",
  "daily-notes.json",
  "templates.json",
  "graph.json",
  "backlink.json",
  "outgoing-link.json",
  "page-preview.json",
  "starred.json",
  "bookmarks.json",
  "command-palette.json",
  "quick-switcher.json",
  "note-composer.json",
  "zk-prefixer.json",
  "file-explorer.json",
  "switcher.json",
  "types.json",
  "canvas.json",
  "slides.json",
  "properties.json",
  "audio-recorder.json",
  "outline.json",
  "word-count.json",
]
export const roots = [
  "app.json",
  "appearance.json",
  "hotkeys.json",
  "community-plugins.json",
  ...coreFiles,
]
export const selfPackage = "plugins/obsync/package"
export const pluginId = (id: string) =>
  /^[a-zA-Z0-9_-]+$/.test(id) && validPath(id) && canonical(id) !== "obsync"
export function category(path: string): Category | undefined {
  if (!validPath(path)) return
  if (path === "app.json") return "general"
  if (path === "hotkeys.json") return "hotkeys"
  if (path === "appearance.json") return "appearance"
  if (path === "community-plugins.json") return "enabled"
  if (coreFiles.includes(path)) return "core"
  const parts = path.split("/")
  if (parts.length === 2 && parts[0] === "snippets" && parts[1].endsWith(".css")) return "snippets"
  if (parts.length !== 3) return
  if (parts[0] === "themes" && parts[2] === "package") return "themes"
  if (parts[0] !== "plugins" || !pluginId(parts[1])) return
  if (parts[2] === "package") return "plugins"
  if (parts[2] === "data.json") return "data"
}
export function allowed(path: string, prefs: Preferences) {
  const kind = category(path)
  return (
    prefs.enabled &&
    !!kind &&
    !prefs.disabled.includes(kind) &&
    (!path.startsWith("plugins/") || !prefs.excluded.includes(canonical(path.split("/")[1])))
  )
}
export const bundle = (path: string) => path.endsWith("/package")
export const members = (path: string) => {
  if (!bundle(path)) return [path]
  const prefix = path.slice(0, -7)
  const names = path.startsWith("plugins/")
    ? ["manifest.json", "main.js", "styles.css"]
    : ["manifest.json", "theme.css"]
  return names.map((name) => prefix + name)
}
export function validateConfig({ path, file }: ConfigChange, update = false) {
  check(update ? path === selfPackage && file : category(path), "Unsupported configuration path")
  if (!file) return
  validate({ id: "0".repeat(32), file })
  check(file.path === path && file.size <= 64 * 1024 * 1024, "Invalid configuration entry")
  if (bundle(path) || category(path) === "data")
    check(typeof file.version === "string" && !!file.version)
}
export function manifest(path: string, text: string) {
  const info = JSON.parse(text)
  check(info && typeof info.version === "string" && !!info.version, "Invalid manifest version")
  if (path.startsWith("plugins/")) {
    check(
      info.id === path.split("/")[1] && (pluginId(info.id) || path === selfPackage),
      "Plugin folder and manifest ID differ",
    )
    check(info.isDesktopOnly === undefined || typeof info.isDesktopOnly === "boolean")
  }
  check(info.minAppVersion === undefined || typeof info.minAppVersion === "string")
  return {
    version: info.version as string,
    desktop: !!info.isDesktopOnly,
    minimum: info.minAppVersion as string | undefined,
  }
}

// One content-addressed object per release, with an explicit absent optional stylesheet.
// Never accept member names from an archive or evaluate downloaded code.
export function unpack(path: string, data: Bytes) {
  const parts: unknown = JSON.parse(decode(data))
  check(
    Array.isArray(parts) &&
      parts.length === members(path).length &&
      parts.every((s, i) => typeof s === "string" || (i === 2 && s === null)) &&
      parts[0] &&
      parts[1],
    "Incomplete package",
  )
  return {
    info: manifest(path, parts[0]),
    files: parts.map((s: string | null) => (s === null ? null : utf(s))),
  }
}
export function newer(a: string, b: string) {
  if (![a, b].every((v) => /^\d+\.\d+\.\d+$/.test(v))) return 0
  const x = a.split(".").map(Number),
    y = b.split(".").map(Number)
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}
export function normalize(path: string, bytes: Bytes) {
  const s = decode(bytes)
  if (category(path) === "snippets") return bytes
  let value: Value = JSON.parse(s)
  if (category(path) === "enabled" || (path === "core-plugins.json" && Array.isArray(value))) {
    check(Array.isArray(value) && value.every((id) => typeof id === "string"), "Invalid enabled list")
    value = [...new Set(value)].sort()
  }
  return utf(serialize(value))
}

// Rules are shared by all clients. Never let a paired device supply the policy.
const localFields = new Map<string, string[]>([["plugins/zotflow/data.json", ["viewStates"]]])
export function hasLocalFields(path: string) {
  return localFields.has(path)
}
function settingsObject(bytes: Bytes) {
  const value: Value = JSON.parse(decode(bytes))
  check(value && typeof value === "object" && !Array.isArray(value), "Expected plugin settings object")
  return value
}

// A local-only remainder represents absence on the shared side. This avoids
// republishing a file when a paired device deleted the shared settings.
export function sharedSettings(path: string, bytes: Bytes): Bytes | null {
  const fields = localFields.get(path)
  if (!fields) return normalize(path, bytes)
  const value = settingsObject(bytes)
  for (const key of fields) delete value[key]
  return Object.keys(value).length ? utf(serialize(value)) : null
}
export function localSettings(path: string, incoming: Bytes | null, current: Bytes | null) {
  const fields = localFields.get(path)
  if (!fields) return incoming && normalize(path, incoming)
  const value = incoming ? settingsObject(incoming) : {}
  const local = current ? settingsObject(current) : {}
  for (const key of fields) {
    delete value[key]
    if (Object.prototype.hasOwnProperty.call(local, key)) value[key] = local[key]
  }
  return Object.keys(value).length ? utf(serialize(value)) : null
}
