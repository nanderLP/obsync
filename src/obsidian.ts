import type { Editors } from "./editors"
import { type Vault, Platform, requestUrl, normalizePath } from "obsidian"
import { decode, randomId } from "./crypto"
import { type Disk } from "./disk"
import { check } from "./model"
import type { PartialStore, Transport } from "./remote"
import type { Slots } from "./state"

export function endpoint(value: string) {
  const u = new URL(value)
  check(
    u.protocol === "https:" ||
      (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)),
    "Use HTTPS, except on localhost.",
  )
  check(
    !u.search && !u.hash && !u.username && !u.password,
    "Use the relay URL without credentials or query parameters.",
  )
  return u.href.replace(/\/+$/, "")
}

export function transport(url: string, token: string, active: () => boolean): Transport {
  const base = endpoint(url)
  check(/^[A-Za-z0-9_=-]{32,128}$/.test(token), "Enter the relay token")
  return async (method, path, body) => {
    check(active(), "Sync stopped")
    let timer: number | undefined
    try {
      const response = await Promise.race([
        requestUrl({
          url: base + path,
          method,
          body: body?.buffer,
          headers: { Authorization: "Bearer " + token },
          contentType: method === "POST" ? "application/json" : "application/octet-stream",
          throw: false,
        }),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => reject(Error("Relay timed out")), 45000)
        }),
      ])
      check(active(), "Sync stopped")
      return { status: response.status, data: new Uint8Array(response.arrayBuffer) }
    } finally {
      window.clearTimeout(timer)
    }
  }
}

function ensureCanonical(path: string) {
  check(normalizePath(path) === path, "Path cannot be represented safely: " + path)
}

export function vaultStorage(vault: Vault, client: string, active: () => boolean, editors: Editors) {
  const a = vault.adapter
  const guard = () => check(active(), "Sync stopped")
  async function parents(path: string) {
    ensureCanonical(path)
    let parent = ""
    for (const segment of path.split("/").slice(0, -1)) {
      parent = parent ? parent + "/" + segment : segment
      if (!(await a.exists(parent))) {
        guard()
        await a.mkdir(parent)
      }
    }
  }
  const slots: Slots = {
    async read(i) {
      const path = ".obsync-state/" + client + "-" + i
      return (await a.exists(path)) ? await a.read(path) : null
    },
    async write(i, text) {
      const path = ".obsync-state/" + client + "-" + i
      await parents(path)
      guard()
      await a.write(path, text)
    },
  }
  let scans = new Map<string, string>()
  let refresh = 0
  const ignored = (path: string) =>
    path.split("/").some((part) => part.startsWith(".")) ||
    path === vault.configDir ||
    path.startsWith(vault.configDir + "/")
  const stamp = (s: { mtime: number; size: number; ctime: number }) =>
    [s.mtime, s.size, s.ctime].join("/")
  const disk: Disk = {
    async children(path) {
      ensureCanonical(path)
      return (await a.exists(path)) ? a.list(path) : { files: [], folders: [] }
    },
    async stamp(path) {
      ensureCanonical(path)
      const info = await a.stat(path)
      return info ? stamp(info) : null
    },
    editing: () => editors.pending(),
    async list(dirty, found) {
      // Events update individual entries. Periodic adapter walks also catch
      // external writes missed by Obsidian's index.
      if (dirty && Date.now() < refresh) {
        for (const path of dirty) {
          if (ignored(path)) continue
          ensureCanonical(path)
          const s = await a.stat(path)
          if (s?.type === "folder" || (!s && !scans.has(path))) {
            refresh = 0
            break
          }
          if (s) scans.set(path, stamp(s))
          else scans.delete(path)
        }
        if (refresh) return Array.from(scans, ([path, stamp]) => ({ path, stamp }))
      }
      const result = []
      const folders = ["/"]
      while (folders.length) {
        const { folders: dirs, files } = await a.list(folders.pop()!)
        for (const dir of dirs) if (!ignored(dir)) folders.push(dir)
        for (const path of files) {
          if (ignored(path)) continue
          ensureCanonical(path)
          const stat = await a.stat(path)
          check(stat?.type === "file", "Vault changed during scan")
          result.push({ path, stamp: stamp(stat) })
          found?.(result.length)
        }
      }
      scans = new Map(result.map((item) => [item.path, item.stamp]))
      refresh = Date.now() + 120000
      return result
    },
    async read(path) {
      ensureCanonical(path)
      if (!(await a.exists(path, true))) return null
      return new Uint8Array(await a.readBinary(path))
    },
    async move(from, to) {
      await parents(to)
      check(!(await a.exists(to)), "Destination in use: " + to)
      guard()
      if (!from.startsWith(".")) editors.guard(from)
      await a.rename(from, to)
    },
    async write(path, data) {
      await parents(path)
      check(!(await a.exists(path)), "Destination in use: " + path)
      guard()
      await a.writeBinary(path, data.buffer)
    },
    async replace(path, before, after) {
      ensureCanonical(path)
      guard()
      if (!Platform.isMobile && "getFullPath" in a && typeof a.getFullPath === "function") {
        // Replace each file by a same-directory rename. A torn main.js
        // would prevent the plugin from loading its recovery journal.
        const fs: typeof import("node:fs/promises") = require("fs/promises")
        const target = a.getFullPath(path)
        const temp = target + "." + randomId() + ".tmp"
        await fs.writeFile(temp, after, { flag: "wx" })
        try {
          check((await fs.readFile(target)).equals(before), "Obsync files changed while updating")
          guard()
          await fs.rename(temp, target)
        } catch (e) {
          await fs.unlink(temp).catch(() => {})
          throw e
        }
        return
      }
      await a.process(path, (current) => {
        guard()
        check(current === decode(before), "Obsync files changed while updating")
        return decode(after)
      })
    },
    async processText(path, oldData, newData) {
      const file = vault.getFileByPath(path)
      if (!file) return false
      let previous: string, next: string
      try {
        previous = decode(oldData)
        next = decode(newData)
      } catch {
        return false
      }
      guard()
      await vault.process(file, (current) => {
        guard()
        editors.guard(path, current)
        check(file.path === path && current === previous, "Note changed during sync")
        return next
      })
      const saved = await a.readBinary(path)
      check(
        saved.byteLength === newData.length && new Uint8Array(saved).every((v, i) => newData[i] === v),
        "Note changed during save",
      )
      return true
    },
  }
  const part = (id: string) => ".obsync-state/" + client + "-part-" + id
  const partials: PartialStore = {
    read: (id) => disk.read(part(id)),
    async write(id, bytes) {
      const path = part(id)
      await parents(path)
      guard()
      await a.writeBinary(path, bytes.buffer)
    },
    async remove(id) {
      const path = part(id)
      if (await a.exists(path)) {
        guard()
        await a.remove(path)
      }
    },
  }
  return { slots, disk, partials }
}
