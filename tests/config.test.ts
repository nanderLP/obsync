import test from "node:test"
import assert from "node:assert/strict"
import { ConfigSync } from "../src/config"
import { type Preferences, defaults, category } from "../src/config-files"
import { mergeJson, ordered } from "../src/json-merge"
import { Memory, setup } from "./helpers"
import { type Remote } from "../src/remote"
import { genesis } from "../src/model"
import { decode } from "../src/crypto"

class Vault extends Memory {
  configSlots: (string | null)[] = [null, null]
  async children(dir: string) {
    const prefix = dir + "/"
    const paths = [...this.files.keys()].filter((p) => p.startsWith(prefix))
    const files = paths.filter((p) => !p.slice(prefix.length).includes("/"))
    const folders = [
      ...new Set(
        paths
          .filter((p) => !files.includes(p))
          .map((p) => prefix + p.slice(prefix.length).split("/")[0]),
      ),
    ]
    return { files, folders }
  }
}
function client(relay: Remote, root = ".obsidian", mobile = false) {
  const disk = new Vault(),
    prefs: Preferences = { ...defaults(), enabled: true }
  const env = { root, mobile, supports: (s: string) => s !== "99.0.0" }
  let time = 0
  const load = () =>
    new ConfigSync(
      disk,
      relay,
      {
        read: async (i) => disk.configSlots[i],
        write: async (i, s) => {
          disk.configSlots[i] = s
        },
      },
      env,
      prefs,
      () => time,
    )
  let engine = load()
  const file = (path: string) => root + "/" + path
  const put = (path: string, text: string) => disk.put(file(path), text)
  const json = (path: string, value: unknown) => put(path, JSON.stringify(value))
  const text = (path: string) => disk.text(file(path))
  const get = (path: string) => JSON.parse(text(path) ?? "null")
  function plugin(id: string, version = "1.0.0", desktop = false) {
    json("plugins/" + id + "/manifest.json", {
      id,
      version,
      isDesktopOnly: desktop,
      minAppVersion: "1.0.0",
    })
    put("plugins/" + id + "/main.js", "code " + version)
  }
  async function sync(...args: Parameters<ConfigSync["sync"]>) {
    time += 4000
    return engine.sync(...args)
  }
  async function settle() {
    for (let i = 0; i < 8; i++) {
      const r = await sync()
      if (!r.waiting) return r
    }
    throw Error("Did not settle")
  }
  return {
    disk,
    advance: (ms: number) => {
      time += ms
    },
    prefs,
    plugin,
    text,
    put,
    json,
    get,
    file,
    sync,
    settle,
    recover: () => engine.recover(),
    restart: () => {
      engine = load()
    },
  }
}

test("configuration allowlist rejects traversal, self, hidden, and runtime files", () => {
  for (const p of [
    "workspace.json",
    "workspace-mobile.json",
    ".git/config",
    "plugins/obsync/package",
    "plugins/OBSYNC/data.json",
    "plugins/x/main.js",
    "themes/../package",
    "plugins/../data.json",
    "snippets/.hidden.css",
    "sync.json",
    "plugins/x/cache.json",
    "plugins/x/foo/data.json",
    "themes/a/b/package",
  ])
    assert.equal(category(p), undefined, p)
})
test("JSON merges distinguish null, removal, escaped paths, arrays and literal keys", () => {
  const base = ordered(JSON.parse('{"a/b~":1,"d":false,"arr":[1],"__proto__":{"x":1}}'))
  const l = ordered(JSON.parse('{"a/b~":null,"arr":[2],"__proto__":{"x":2}}'))
  const r = ordered(JSON.parse('{"a/b~":3,"d":true,"arr":[3],"__proto__":{"x":1}}'))
  const first = mergeJson(base, l, r)
  assert.deepEqual(
    first.issues.map((i) => i.path),
    ["/a~1b~0", "/arr", "/d"],
  )
  const resolved = mergeJson(base, l, r, { "/d": "local", "/arr": "remote", "/a~1b~0": "local" })
  assert.deepEqual(resolved.value, JSON.parse('{"a/b~":null,"arr":[3],"__proto__":{"x":2}}'))
  assert.equal(resolved.issues.length, 0)
})
test("plugin installs across custom roots, enables, updates as a unit and preserves local state", async (t) => {
  const { a, b } = await setup(t)
  const mac = client(a.engine.relay),
    phone = client(b.engine.relay, ".phone", true)
  mac.plugin("linter")
  mac.plugin("desktop", "1.0.0", true)
  mac.plugin("obsync")
  mac.json("community-plugins.json", ["obsync", "linter", "desktop"])
  mac.json("plugins/linter/data.json", { rules: { cap: true, trim: false } })
  mac.put("plugins/linter/styles.css", "body {}")
  mac.put("plugins/linter/key.txt", "private")
  mac.json("workspace.json", { active: "x" })
  mac.put("themes/Sun/theme.css", "body {color:red}")
  mac.json("themes/Sun/manifest.json", { version: "1.0.0" })
  phone.json("community-plugins.json", ["obsync"])
  await mac.settle()
  assert.deepEqual((await phone.settle()).conflicts, [])
  assert.equal(phone.text("plugins/linter/main.js"), "code 1.0.0")
  assert.equal(phone.text("plugins/linter/styles.css"), "body {}")
  assert.equal(phone.text("plugins/desktop/main.js"), null)
  assert.equal(phone.text("plugins/obsync/main.js"), null)
  assert.equal(phone.text("plugins/linter/key.txt"), null)
  assert.equal(phone.text("workspace.json"), null)
  assert.equal(phone.text("themes/Sun/theme.css"), "body {color:red}")
  assert.deepEqual(phone.get("community-plugins.json").sort(), ["linter", "obsync"])
  assert.deepEqual(phone.get("plugins/linter/data.json"), { rules: { cap: true, trim: false } })
  mac.plugin("linter", "2.0.0")
  mac.disk.files.delete(mac.file("plugins/linter/styles.css"))
  await mac.settle()
  await phone.settle()
  assert.equal(phone.text("plugins/linter/main.js"), "code 2.0.0")
  assert.equal(phone.get("plugins/linter/manifest.json").version, "2.0.0")
  assert.equal(phone.text("plugins/linter/styles.css"), null)
  assert.deepEqual(phone.get("plugins/linter/data.json"), { rules: { cap: true, trim: false } })
  assert.deepEqual((await mac.settle()).conflicts, [])
  assert.ok(mac.get("community-plugins.json").includes("desktop"))
  phone.restart()
  assert.deepEqual((await phone.settle()).conflicts, [])
  assert.equal((await phone.sync()).restart, false)
})
test("offline settings changes converge, ignore formatting, and only review changed keys", async (t) => {
  const { a, b } = await setup(t)
  const x = client(a.engine.relay),
    y = client(b.engine.relay)
  const path = "app.json"
  x.json(path, { rules: { trim: true, sort: true }, a: 1 })
  await x.settle()
  await y.settle()
  x.json(path, { rules: { trim: false, sort: true }, a: 2 })
  y.json(path, { rules: { trim: true, sort: false }, a: 3 })
  await x.settle()
  const c = (await y.settle()).conflicts[0]
  assert.deepEqual(
    c.issues?.map((i) => i.path),
    ["/a"],
  )
  assert.equal(
    (await y.sync({ choice: "custom", conflict: c, picks: { "/a": "local" } })).resolved,
    true,
  )
  await x.settle()
  assert.deepEqual(x.get(path), { rules: { trim: false, sort: false }, a: 3 })
  const count = (await a.engine.history()).length
  x.put(path, '{"rules":{"trim":false, "sort":false},"a":3}')
  x.restart()
  assert.equal((await x.settle()).restart, false)
  assert.equal((await a.engine.history()).length, count)
  assert.deepEqual((await y.settle()).conflicts, [])
  x.json(path, { a: 5 })
  y.json(path, { a: 7 })
  await x.settle()
  const stale = (await y.settle()).conflicts[0]
  y.json(path, { a: 8 })
  assert.equal((await y.sync({ choice: "remote", conflict: stale })).resolved, false)
  assert.deepEqual(y.get(path), { a: 8 })
})
test("settings use encrypted separate changes, do not block notes, and survive opt out", async (t) => {
  const { a, b, keys, send } = await setup(t)
  const x = client(a.engine.relay),
    y = client(b.engine.relay)
  x.json("hotkeys.json", { cmd: ["test"] })
  x.put("app.json", "{broken")
  x.put("snippets/test.css", "a\nb\nc\n")
  assert.deepEqual((await x.settle()).invalid, ["app.json"])
  const rows = JSON.parse(
    decode((await send("POST", "/v1/pull", new TextEncoder().encode(JSON.stringify(genesis())))).data),
  ).rows
  assert.ok(!JSON.stringify(rows).includes("hotkeys"))
  const first = await keys.open("log:1:" + genesis().hash, rows[0].body)
  assert.deepEqual(first.changes, [])
  assert.ok(first.configChanges.length)
  b.disk.put("note.md", "hi")
  await b.sync()
  await a.sync()
  assert.equal(a.disk.text("note.md"), "hi")
  assert.equal(b.disk.files.size, 1)
  await y.settle()
  y.prefs.disabled.push("hotkeys")
  y.disk.files.delete(y.file("hotkeys.json"))
  await y.settle()
  await x.settle()
  assert.deepEqual(x.get("hotkeys.json"), { cmd: ["test"] })
  x.put("snippets/test.css", "A\nb\nc\n")
  y.put("snippets/test.css", "a\nb\nC\n")
  await x.settle()
  await y.settle()
  await x.settle()
  assert.equal(x.text("snippets/test.css"), "A\nb\nC\n")
})
test("manual approval, plugin exclusions, and interrupted installs", async (t) => {
  const { a, b } = await setup(t)
  const x = client(a.engine.relay),
    y = client(b.engine.relay)
  x.plugin("linter")
  x.plugin("secret")
  x.json("plugins/secret/data.json", { api: "keep private" })
  y.prefs.excluded = ["secret"]
  y.prefs.approveCode = true
  await x.settle()
  const [approval] = (await y.settle()).conflicts
  assert.equal(approval.path, "plugins/linter/package")
  assert.equal(y.text("plugins/linter/main.js"), null)
  const move = y.disk.move.bind(y.disk)
  y.disk.move = async (from, to) => {
    if (to.endsWith("manifest.json")) throw Error("power loss")
    await move(from, to)
  }
  await assert.rejects(y.sync({ choice: "remote", conflict: approval }), /power loss/)
  assert.equal(y.text("plugins/linter/manifest.json"), null)
  y.disk.move = move
  y.restart()
  assert.deepEqual((await y.settle()).conflicts, [])
  assert.equal(y.get("plugins/linter/manifest.json").version, "1.0.0")
  assert.equal(y.text("plugins/secret/data.json"), null)
  assert.equal(y.text("plugins/secret/main.js"), null)
})

test("Linter rules converge after independent offline edits without repeated writes", async (t) => {
  const { a, b } = await setup(t)
  const x = client(a.engine.relay),
    y = client(b.engine.relay)
  const path = "plugins/linter/data.json"
  x.plugin("linter")
  x.json(path, { rules: { trim: { enabled: false }, yaml: { enabled: false } }, ignore: ["Archive"] })
  await x.settle()
  await y.settle()
  const l = x.get(path),
    r = y.get(path)
  l.rules.trim.enabled = true
  r.rules.yaml.enabled = true
  x.json(path, l)
  y.json(path, r)
  await x.settle()
  assert.deepEqual((await y.settle()).conflicts, [])
  await x.settle()
  assert.deepEqual(x.get(path), {
    rules: { trim: { enabled: true }, yaml: { enabled: true } },
    ignore: ["Archive"],
  })
  assert.deepEqual(y.get(path), x.get(path))
  const versions = (await a.engine.history()).length
  for (let i = 0; i < 3; i++) {
    x.restart()
    y.restart()
    for (const device of [x, y]) {
      const report = await device.settle()
      assert.deepEqual(report.conflicts, [])
      assert.equal(report.restart, false)
    }
  }
  assert.equal((await a.engine.history()).length, versions)
})
test("removal requires review and never erases plugin settings", async (t) => {
  const { a, b } = await setup(t)
  const x = client(a.engine.relay),
    y = client(b.engine.relay)
  x.plugin("linter")
  x.json("community-plugins.json", ["obsync", "linter"])
  x.json("plugins/linter/data.json", { favorite: true })
  await x.settle()
  await y.settle()
  for (const name of ["manifest.json", "main.js", "data.json"])
    x.disk.files.delete(x.file("plugins/linter/" + name))
  x.json("community-plugins.json", ["obsync"])
  await x.settle()
  const [c] = (await y.settle()).conflicts
  assert.equal(c.path, "plugins/linter/package")
  assert.equal(y.text("plugins/linter/main.js"), "code 1.0.0")
  await y.sync({ choice: "remote", conflict: c })
  await y.settle()
  assert.equal(y.text("plugins/linter/main.js"), null)
  assert.deepEqual(y.get("plugins/linter/data.json"), { favorite: true })
  assert.ok(!y.get("community-plugins.json").includes("linter"))
})
test("declining a release cannot delete it from other devices", async (t) => {
  const { a, b } = await setup(t)
  const x = client(a.engine.relay),
    y = client(b.engine.relay)
  x.plugin("linter")
  y.prefs.approveCode = true
  await x.settle()
  const [c] = (await y.settle()).conflicts
  const report = await y.sync({ conflict: c, choice: "local" })
  assert.equal(report.exclude, "linter")
  y.prefs.excluded.push(report.exclude!)
  assert.deepEqual((await y.settle()).conflicts, [])
  assert.deepEqual((await x.settle()).conflicts, [])
  assert.equal(x.text("plugins/linter/main.js"), "code 1.0.0")
})
test("a local edit while staging survives and merges on retry", async (t) => {
  const { a, b } = await setup(t)
  const x = client(a.engine.relay),
    y = client(b.engine.relay)
  x.json("app.json", { a: 1, b: 1 })
  await x.settle()
  await y.settle()
  x.json("app.json", { a: 2, b: 1 })
  await x.settle()
  const write = y.disk.write.bind(y.disk)
  y.disk.write = async (path, bytes) => {
    await write(path, bytes)
    if (path.endsWith("app.json.stage")) y.json("app.json", { a: 1, b: 2 })
  }
  assert.equal((await y.sync()).waiting, true)
  assert.deepEqual(y.get("app.json"), { a: 1, b: 2 })
  y.disk.write = write
  await y.settle()
  await x.settle()
  assert.deepEqual(x.get("app.json"), { a: 2, b: 2 })
})

test("a lost commit reply and concurrent writes rebase without losing either device", async (t) => {
  const { a, b, device, send } = await setup(t)
  let drop = true
  const flaky = device(undefined, async (method, path, data) => {
    const response = await send(method, path, data)
    if (drop && path === "/v1/commit") {
      drop = false
      throw Error("reply lost")
    }
    return response
  })
  const x = client(flaky.engine.relay),
    y = client(b.engine.relay)
  x.json("app.json", { a: 0, b: 0 })
  await assert.rejects(x.settle(), /reply lost/)
  x.restart()
  await x.settle()
  await y.settle()
  assert.equal((await a.engine.history()).length, 1)
  x.json("app.json", { a: 1, b: 0 })
  y.json("app.json", { a: 0, b: 2 })
  await x.sync()
  await y.sync()
  const responses = await Promise.allSettled([x.sync(), y.sync()])
  for (const response of responses)
    if (response.status === "rejected") assert.match(response.reason.message, /Concurrent upload/)
  await x.settle()
  await y.settle()
  await x.settle()
  for (const d of [x, y]) assert.deepEqual(d.get("app.json"), { a: 1, b: 2 })
})

test("ZotFlow positions never travel, even on merge, restart or remote deletion", async (t) => {
  const { a, b } = await setup(t)
  const desktop = client(a.engine.relay),
    phone = client(b.engine.relay, ".phone", true)
  const path = "plugins/zotflow/data.json"
  desktop.plugin("zotflow")
  desktop.json(path, { settings: { a: 1 }, viewStates: { page: 17 }, customThemes: [] })
  await desktop.settle()
  await phone.settle()
  assert.deepEqual(phone.get(path), { settings: { a: 1 }, customThemes: [] })
  phone.json(path, { ...phone.get(path), viewStates: { page: 4 } })
  assert.equal((await phone.sync()).waiting, false)
  desktop.json(path, { ...desktop.get(path), viewStates: { page: 21 } })
  assert.equal((await desktop.sync()).waiting, false)
  phone.json(path, { ...phone.get(path), settings: { a: 2 } })
  desktop.json(path, { ...desktop.get(path), customThemes: ["custom"] })
  await phone.settle()
  desktop.restart()
  assert.deepEqual((await desktop.settle()).conflicts, [])
  await phone.settle()
  assert.deepEqual(desktop.get(path), {
    settings: { a: 2 },
    customThemes: ["custom"],
    viewStates: { page: 21 },
  })
  assert.deepEqual(phone.get(path), { ...desktop.get(path), viewStates: { page: 4 } })
  desktop.disk.files.delete(desktop.file(path))
  await desktop.settle()
  await phone.settle()
  assert.deepEqual(phone.get(path), { viewStates: { page: 4 } })
  assert.equal((await phone.sync()).waiting, false)
  await desktop.settle()
  assert.equal(desktop.text(path), null)
  for await (const entry of a.engine.relay.pull(genesis())) {
    for (const change of entry.configChanges ?? [])
      if (change.path === path && change.file) {
        assert.ok(!("viewStates" in JSON.parse(decode(await a.engine.relay.download(change.file)))))
      }
  }
})

test("legacy remote positions cannot replace local positions or leak through a merge", async (t) => {
  const { a, keys } = await setup(t),
    relay = a.engine.relay,
    desk = client(relay)
  const path = "plugins/zotflow/data.json"
  desk.plugin("zotflow")
  desk.json(path, { viewStates: { page: 1 }, settings: { dark: false }, customThemes: [] })
  await desk.settle()
  let head = genesis()
  for await (const entry of relay.pull(head)) head = entry.head
  const { describe } = await import("../src/model")
  const { utf } = await import("../src/crypto")
  const bytes = utf(
    JSON.stringify({ viewStates: { page: 999 }, settings: { dark: true }, customThemes: [] }),
  )
  const file = { ...(await describe(keys, path, bytes)), version: "1.0.0" }
  await relay.upload(file, await relay.missing(file.blocks), async () => bytes)
  const legacy = await relay.prepare(head, [], [{ path, file }])
  await legacy.publish()
  head = { seq: head.seq + 1, hash: legacy.hash }
  desk.json(path, { ...desk.get(path), customThemes: ["blue"] })
  assert.deepEqual((await desk.settle()).conflicts, [])
  assert.deepEqual(desk.get(path), {
    viewStates: { page: 1 },
    settings: { dark: true },
    customThemes: ["blue"],
  })
  let published = 0
  for await (const entry of relay.pull(head)) {
    const next = entry.configChanges?.find((c) => c.path === path)?.file
    if (next) {
      published++
      assert.equal(JSON.parse(decode(await relay.download(next))).viewStates, undefined)
    }
  }
  assert.equal(published, 1)
})

test("a verified matching note cursor saves a pull, a different cursor never does", async (t) => {
  const { a } = await setup(t),
    relay = a.engine.relay,
    c = client(relay)
  const pull = relay.pull.bind(relay)
  let count = 0
  relay.pull = (...args) => {
    count++
    return pull(...args)
  }
  await c.sync(undefined, false, genesis())
  assert.equal(count, 0)
  await c.sync(undefined, false, { seq: 0, hash: "1".repeat(64) })
  assert.equal(count, 1)
  await c.sync(undefined, false, { seq: 1, hash: "1".repeat(64) })
  assert.equal(count, 2)
})

test("adopting a legacy checkpoint does not rewrite history or resync each scroll", async (t) => {
  const { a, keys } = await setup(t),
    relay = a.engine.relay,
    desk = client(relay)
  const path = "plugins/zotflow/data.json"
  desk.plugin("zotflow")
  await desk.settle()
  let head = genesis()
  for await (const entry of relay.pull(head)) head = entry.head
  const { describe } = await import("../src/model")
  const { utf } = await import("../src/crypto")
  const bytes = utf(JSON.stringify({ viewStates: { page: 999 }, settings: { dark: true } }))
  const file = { ...(await describe(keys, path, bytes)), version: "1.0.0" }
  await relay.upload(file, await relay.missing(file.blocks), async () => bytes)
  const legacy = await relay.prepare(head, [], [{ path, file }])
  await legacy.publish()
  head = { seq: head.seq + 1, hash: legacy.hash }
  await desk.settle()
  assert.deepEqual(desk.get(path), { settings: { dark: true } })
  desk.restart()
  for (let page = 0; page < 4; page++) {
    desk.json(path, { settings: { dark: true }, viewStates: { page } })
    assert.equal((await desk.sync()).waiting, false)
  }
  for await (const _ of relay.pull(head)) assert.fail("Unexpected upload")
  assert.equal(decode(await relay.download(file)), decode(bytes))
})

test("settings cache skips unchanged bytes, checks stamps, manual sync, hourly checks and version changes", async (t) => {
  const { a } = await setup(t),
    desk = client(a.engine.relay),
    path = "plugins/x/data.json"
  const disk = desk.disk
  Object.assign(disk, {
    stamp: async (p: string) =>
      p === ".obsidian" ? "root" : disk.files.has(p) ? String(disk.versions.get(p)) : null,
  })
  desk.plugin("x")
  desk.json(path, { a: 1 })
  await desk.settle()
  let reads = 0
  const read = disk.read.bind(disk)
  disk.read = async (p) => {
    if (p === desk.file(path)) reads++
    return read(p)
  }
  await desk.sync()
  assert.equal(reads, 0)
  desk.json(path, { a: 2 })
  assert.equal((await desk.sync()).waiting, true)
  await desk.settle()
  const changed = reads
  await desk.sync(undefined, true)
  assert.ok(reads > changed)
  const before = reads
  desk.advance(3600000)
  await desk.sync()
  assert.ok(reads > before)
  const cached = reads
  desk.plugin("x", "2.0.0")
  await desk.settle()
  assert.ok(reads > cached)
})

test("same-stamp offline changes survive incoming settings and concurrent scrolling", async (t) => {
  const { a, b } = await setup(t),
    desk = client(a.engine.relay),
    phone = client(b.engine.relay)
  const path = "plugins/zotflow/data.json"
  const disk = desk.disk
  Object.assign(disk, {
    stamp: async (p: string) => (p === ".obsidian" || disk.files.has(p) ? "fixed" : null),
  })
  desk.plugin("zotflow")
  desk.json(path, { viewStates: { page: 1 }, settings: { n: 1 }, customThemes: [] })
  await desk.settle()
  await phone.settle()
  desk.json(path, { viewStates: { page: 2 }, settings: { n: 1 }, customThemes: ["local"] })
  phone.json(path, { settings: { n: 2 }, customThemes: [] })
  await phone.settle()
  const write = disk.write.bind(disk)
  let changed = false
  disk.write = async (p, data) => {
    await write(p, data)
    if (!changed && p.endsWith(".stage")) {
      changed = true
      desk.json(path, { ...desk.get(path), viewStates: { page: 3 } })
    }
  }
  await desk.settle()
  assert.ok(changed)
  assert.deepEqual(desk.get(path), {
    viewStates: { page: 3 },
    settings: { n: 2 },
    customThemes: ["local"],
  })
  await phone.settle()
  assert.deepEqual(phone.get(path), { settings: { n: 2 }, customThemes: ["local"] })
})

async function release(
  c: ReturnType<typeof client>,
  version: string,
  code = "build " + version,
  minimum = "1.11.4",
) {
  const { digest } = await import("../src/crypto")
  const css = ".obsync{--v:" + version + "}"
  c.put("plugins/obsync/main.js", code)
  c.put("plugins/obsync/styles.css", css)
  c.json("plugins/obsync/manifest.json", {
    id: "obsync",
    version,
    minAppVersion: minimum,
    isDesktopOnly: false,
    obsyncBuild: await digest(JSON.stringify([version, code, css])),
  })
}

function selfClient(relay: Remote, root = ".obsidian") {
  const c = client(relay, root)
  const writes: string[] = []
  const disk = Object.assign(c.disk, {
    replace: async (path: string, before: Uint8Array, after: Uint8Array<ArrayBuffer>) => {
      assert.deepEqual(c.disk.files.get(path), before)
      writes.push(path)
      c.disk.put(path, after)
    },
  })
  return { ...c, disk, writes }
}

test("self-updates use a separate record, preserve private files, back up and install manifest last", async (t) => {
  const { a, b } = await setup(t)
  const sender = selfClient(a.engine.relay),
    receiver = selfClient(b.engine.relay, ".phone")
  await release(sender, "0.4.1")
  await release(receiver, "0.4.0")
  receiver.json("plugins/obsync/data.json", { private: true })
  receiver.json("community-plugins.json", ["obsync"])
  await sender.settle()
  let updates = 0
  for await (const entry of a.engine.relay.pull(genesis())) {
    assert.ok(!entry.configChanges?.some((c) => c.path.startsWith("plugins/obsync/")))
    if (entry.update) updates++
  }
  assert.equal(updates, 1)
  let restart = false
  for (let i = 0; i < 4; i++) restart ||= (await receiver.sync()).restart
  assert.ok(restart)
  assert.deepEqual(
    receiver.writes.map((p) => p.split("/").pop()),
    ["styles.css", "main.js", "manifest.json"],
  )
  assert.equal(receiver.text("plugins/obsync/main.js"), "build 0.4.1")
  assert.deepEqual(receiver.get("plugins/obsync/data.json"), { private: true })
  assert.deepEqual(receiver.get("community-plugins.json"), ["obsync"])
  assert.ok(
    [...receiver.disk.files].some(
      ([p, b]) =>
        p.startsWith(".obsync-recovery/") && p.endsWith("/main.js") && decode(b) === "build 0.4.0",
    ),
  )
  receiver.restart()
  await receiver.settle()
  assert.equal(receiver.writes.length, 3)
  await release(sender, "0.4.0")
  await sender.settle()
  assert.equal(sender.text("plugins/obsync/main.js"), "build 0.4.1")
})
test("approval, exclusions and disabled plugin sync gate self-updates", async (t) => {
  const { a, b } = await setup(t)
  const sender = selfClient(a.engine.relay),
    receiver = selfClient(b.engine.relay)
  await release(sender, "0.4.1")
  await release(receiver, "0.4.0")
  await sender.settle()
  receiver.prefs.disabled.push("plugins")
  await receiver.settle()
  receiver.prefs.disabled = []
  receiver.prefs.excluded.push("obsync")
  await receiver.settle()
  receiver.prefs.excluded = []
  receiver.prefs.approveCode = true
  const r = await receiver.settle()
  assert.equal(receiver.writes.length, 0)
  const conflict = r.conflicts.find((c) => c.approval)!
  assert.equal(conflict.path, "plugins/obsync/package")
  assert.equal((await receiver.sync({ conflict, choice: "remote" })).resolved, true)
  assert.equal(receiver.text("plugins/obsync/main.js"), "build 0.4.1")
})
test("self-update never removes a live entry point and resumes an interrupted install offline", async (t) => {
  const { a, b } = await setup(t)
  const sender = selfClient(a.engine.relay),
    receiver = selfClient(b.engine.relay)
  await release(sender, "0.4.2")
  await release(receiver, "0.4.0")
  await sender.settle()
  const replace = receiver.disk.replace
  receiver.disk.replace = async (p, x, y) => {
    if (p.endsWith("/manifest.json")) throw Error("power lost")
    await replace(p, x, y)
  }
  await assert.rejects(receiver.settle(), /power lost/)
  assert.equal(receiver.text("plugins/obsync/main.js"), "build 0.4.2")
  assert.equal(receiver.get("plugins/obsync/manifest.json").version, "0.4.0")
  receiver.disk.replace = replace
  receiver.restart()
  b.engine.relay.pull = async function* () {
    throw Error("offline")
  }
  assert.equal(await receiver.recover(), true)
  assert.equal(receiver.get("plugins/obsync/manifest.json").version, "0.4.2")
})
test("self-update skips incomplete builds, incompatible versions and same-version rewrites", async (t) => {
  const { a, b } = await setup(t)
  const sender = selfClient(a.engine.relay),
    receiver = selfClient(b.engine.relay)
  await release(sender, "0.4.1")
  sender.put("plugins/obsync/main.js", "partial")
  assert.ok((await sender.settle()).invalid.includes("plugins/obsync/package"))
  await release(receiver, "0.4.0")
  await receiver.settle()
  await release(sender, "0.4.1")
  await sender.settle()
  await release(receiver, "0.4.1", "other build")
  assert.ok((await receiver.settle()).invalid.length)
  assert.equal(receiver.writes.length, 0)
  await release(sender, "0.4.2", "future", "99.0.0")
  await sender.settle()
  await receiver.settle()
  assert.equal(receiver.writes.length, 0)
})

test("failed update download leaves the installation untouched until a successful retry", async (t) => {
  const { a, b } = await setup(t)
  const sender = selfClient(a.engine.relay),
    receiver = selfClient(b.engine.relay)
  await release(sender, "0.4.3")
  await release(receiver, "0.4.0")
  await sender.settle()
  const download = b.engine.relay.download.bind(b.engine.relay)
  b.engine.relay.download = async (file, ...args) => {
    if (file.path === "plugins/obsync/package") throw Error("connection interrupted")
    return download(file, ...args)
  }
  await assert.rejects(receiver.settle(), /connection interrupted/)
  assert.equal(receiver.writes.length, 0)
  assert.equal(receiver.text("plugins/obsync/main.js"), "build 0.4.0")
  b.engine.relay.download = download
  await receiver.settle()
  assert.equal(receiver.text("plugins/obsync/main.js"), "build 0.4.3")
})
