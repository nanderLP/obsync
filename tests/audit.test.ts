import test from "node:test"
import assert from "node:assert/strict"
import { Scanner } from "../src/disk"
import { hour } from "../src/audit"
import { Memory, setup } from "./helpers"

test("rolling checks repair missed same-stamp edits, spread reads, and respect events and manual sync", async (t) => {
  const { keys } = await setup(t)
  const disk = new Memory()
  let time = 0,
    reads = 0
  const scanner = new Scanner(() => time)
  const read = disk.read.bind(disk)
  disk.read = async (path) => {
    reads++
    return read(path)
  }
  for (let i = 0; i < 120; i++) disk.put(i + ".md", "old")
  const initial = await scanner.scan(disk, keys)
  assert.equal(reads, 120)
  reads = 0
  await scanner.scan(disk, keys)
  assert.equal(reads, 0)
  for (let i = 0; i < 120; i++) disk.files.set(i + ".md", new TextEncoder().encode("new"))
  let latest = initial
  for (time = 30000; time <= hour; time += 30000) {
    reads = 0
    latest = await scanner.scan(disk, keys)
    assert.ok(reads < 12)
  }
  for (const [path, file] of latest) assert.notDeepEqual(file, initial.get(path))
  disk.files.set("1.md", new TextEncoder().encode("abc"))
  scanner.invalidate("1.md")
  assert.notDeepEqual((await scanner.scan(disk, keys)).get("1.md"), latest.get("1.md"))
  disk.put("2.md", "metadata changed")
  assert.notDeepEqual((await scanner.scan(disk, keys)).get("2.md"), latest.get("2.md"))
  reads = 0
  await scanner.scan(disk, keys, true)
  assert.equal(reads, 120)
})
