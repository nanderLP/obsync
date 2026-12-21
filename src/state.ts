import { type Keys } from "./crypto"
import { type Tree, type Head, type Version, genesis, check } from "./model"

export type Operation = { id: string; before: Version; after: Version; backup: string }
export type State = {
  generation: number
  head: Head
  remote: Tree
  base: Tree
  links: Record<string, string>
  pending?: { receipt?: string; operations: Operation[] }
}
export interface Slots {
  read(slot: number): Promise<string | null>
  write(slot: number, text: string): Promise<void>
}
export const emptyState = (): State => ({
  generation: 0,
  head: genesis(),
  remote: {},
  base: {},
  links: {},
})

// Keep one valid generation through any torn write. Mirror before changing
// the vault, so either replica is enough to complete an interrupted apply.
export class Checkpoints<T extends { generation: number }> {
  private first = 0
  recovered = false
  constructor(
    private keys: Keys,
    private slots: Slots,
    private label: string,
    private empty: () => T,
  ) {}
  async load() {
    let best: T | undefined
    let bad = false
    for (const slot of [0, 1]) {
      const raw = await this.slots.read(slot)
      if (raw === null) continue
      try {
        const state: T = await this.keys.open(this.label, raw)
        check(Number.isSafeInteger(state.generation))
        if (!best || best.generation < state.generation) {
          best = state
          this.first = 1 - slot
        }
      } catch {
        bad = true
      }
    }
    this.recovered = bad && !best
    return best ?? this.empty()
  }
  async save(state: T) {
    state.generation++
    const raw = await this.keys.seal(this.label, state)
    for (const slot of [this.first, 1 - this.first]) {
      await this.slots.write(slot, raw)
      check((await this.slots.read(slot)) === raw, "Checkpoint write failed")
      this.first = 1 - slot
    }
  }
}

export class Journal extends Checkpoints<State> {
  constructor(keys: Keys, slots: Slots) {
    super(keys, slots, "checkpoint:v1", emptyState)
  }
}
