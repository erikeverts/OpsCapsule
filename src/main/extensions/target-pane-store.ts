import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  paneLayoutSchema,
  terminalPaneLayout,
  type PaneLayout,
} from "../../shared/contracts.js";
import type { CapsulePaneView } from "../../shared/extensions.js";

interface PaneScope {
  workspaceId: string;
  targetId: string;
  paneViews: CapsulePaneView[];
}

function availableLayout(scope: PaneScope, layout: PaneLayout): PaneLayout {
  const available = new Set(
    scope.paneViews.map((view) => view.extensionId + "/" + view.id),
  );
  const open = [...new Set(layout.open)].filter((key) => available.has(key));
  return {
    open,
    selected: open.includes(layout.selected) ? layout.selected : "terminal",
  };
}

interface NoteScope {
  workspaceId: string;
  targetId: string;
  extensionId: string;
  viewId: string;
}

// Scope is resolved from the live session and its registered view in the main process.
export class TargetPaneStore {
  private pending = new Map<
    string,
    { latest: string | undefined; done: Promise<void> }
  >();
  constructor(private readonly workspaceState: string) {}

  private path(scope: NoteScope) {
    return join(
      this.workspaceState,
      scope.workspaceId,
      "pane-views",
      scope.targetId,
      scope.extensionId,
      scope.viewId + ".txt",
    );
  }

  private layoutPath(scope: PaneScope) {
    return join(
      this.workspaceState,
      scope.workspaceId,
      "pane-views",
      scope.targetId,
      ".tabs.json",
    );
  }

  async readLayout(scope: PaneScope): Promise<PaneLayout> {
    const raw = await this.readFile(this.layoutPath(scope));
    if (raw !== undefined) {
      try {
        return availableLayout(scope, paneLayoutSchema.parse(JSON.parse(raw)));
      } catch {
        return terminalPaneLayout;
      }
    }
    // Before layouts existed, saved note content is the only evidence that a
    // target used a view. An explicitly closed tab always has a saved layout.
    for (const view of scope.paneViews) {
      if (view.presentation !== "plain-text-note") continue;
      const note = await this.readNote({
        ...scope,
        extensionId: view.extensionId,
        viewId: view.id,
      });
      if (note.length) {
        const key = view.extensionId + "/" + view.id;
        return { open: [key], selected: key };
      }
    }
    return terminalPaneLayout;
  }

  saveLayout(scope: PaneScope, layout: PaneLayout) {
    return this.writeFile(
      this.layoutPath(scope),
      JSON.stringify(availableLayout(scope, layout)),
    );
  }

  async readNote(scope: NoteScope) {
    return (await this.readFile(this.path(scope))) ?? "";
  }

  private async readFile(path: string) {
    await this.pending.get(path)?.done;
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  saveNote(scope: NoteScope, text: string) {
    return this.writeFile(this.path(scope), text);
  }

  private writeFile(path: string, text: string) {
    const queued = this.pending.get(path);
    if (queued) {
      queued.latest = text;
      return queued.done;
    }
    const batch = {
      latest: text as string | undefined,
      done: Promise.resolve(),
    };
    this.pending.set(path, batch);
    batch.done = this.writeBatch(path, batch);
    return batch.done;
  }

  private async writeBatch(
    path: string,
    batch: { latest: string | undefined },
  ) {
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      while (batch.latest !== undefined) {
        const text = batch.latest;
        batch.latest = undefined;
        const tmp = path + "." + randomUUID() + ".tmp";
        try {
          await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
          await rename(tmp, path);
        } finally {
          await rm(tmp, { force: true });
        }
      }
    } finally {
      this.pending.delete(path);
    }
  }

  get saving() {
    return this.pending.size > 0;
  }

  async drain() {
    while (this.saving)
      await Promise.allSettled(
        [...this.pending.values()].map((batch) => batch.done),
      );
  }
}
