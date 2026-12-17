import { MarkdownView, type App } from "obsidian"
import { Unsaved } from "./disk"

const comparable = (s: string) => s.replace(/\r\n/g, "\n")

export class Editors {
  private saving = new Set<string>()
  private touched = new WeakMap<MarkdownView, MarkdownView["file"]>()
  constructor(private app: App) {}

  change(view: unknown) {
    if (view instanceof MarkdownView) this.touched.set(view, view.file)
  }

  private views() {
    return this.app.workspace
      .getLeavesOfType("markdown")
      .map((leaf) => leaf.view)
      .filter(
        (view): view is MarkdownView =>
          view instanceof MarkdownView && !!view.file && view.getMode() === "source",
      )
  }

  pending() {
    const paths = new Set(this.saving)
    for (const view of this.views()) {
      if (comparable(view.getViewData()) !== comparable(view.data)) paths.add(view.file!.path)
    }
    return paths
  }

  // Check again inside Vault.process. A user can start typing while a
  // download is in flight, or the host can be midway through its own save.
  guard(path: string, current?: string) {
    if (this.saving.has(path)) throw new Unsaved()
    for (const view of this.views()) {
      if (
        view.file?.path === path &&
        comparable(view.getViewData()) !== comparable(current ?? view.data)
      )
        throw new Unsaved()
    }
  }

  // Only expedite native saves for editors that changed on this device.
  // Never flush an old view over a concurrently changed disk version.
  async flush(active: () => boolean) {
    const views = this.views()
    for (const view of views) {
      const file = view.file
      if (!file || this.touched.get(view) !== file || this.saving.has(file.path)) continue
      const path = file.path
      const baseline = view.data
      if (comparable(view.getViewData()) === comparable(baseline)) continue
      if (
        views.some(
          (other) =>
            other !== view && other.file?.path === path && other.getViewData() !== view.getViewData(),
        )
      )
        continue
      this.saving.add(path)
      try {
        const disk = await this.app.vault.read(file)
        if (
          active() &&
          file === view.file &&
          file.path === path &&
          view.data === baseline &&
          disk === baseline &&
          this.views().includes(view)
        )
          await view.save()
      } finally {
        this.saving.delete(path)
      }
    }
  }
}
