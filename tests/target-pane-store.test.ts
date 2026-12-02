import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TargetPaneStore } from "../src/main/extensions/target-pane-store.js";
import { createBuiltInExtensionHost } from "../src/main/extensions/built-ins.js";
import { parseExtensionManifest } from "../src/shared/extensions.js";
import { scratchpadExtension } from "../src/main/extensions/scratchpad.js";

it("offers the declared note only when its bundled extension is enabled", async () => {
  const host = createBuiltInExtensionHost();
  const views = await host.paneViews(async () => true);
  expect(views).toEqual([
    {
      id: "notes",
      label: "Scratchpad",
      scope: "target",
      presentation: "plain-text-note",
      extensionId: "dev.opscapsule.scratchpad",
    },
  ]);
  expect(
    await host.paneViews(async (id) => id !== "dev.opscapsule.scratchpad"),
  ).toEqual([]);
  const manifest = parseExtensionManifest(scratchpadExtension.manifest);
  manifest.permissions.host.privateState = [];
  expect(() => parseExtensionManifest(manifest)).toThrow(
    "private target state",
  );
});

it("restores target-local tabs, including an explicit close, across restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "target-pane-layout-"));
  const view = {
    id: "notes",
    extensionId: "dev.opscapsule.scratchpad",
    presentation: "plain-text-note",
    scope: "target",
    label: "Scratchpad",
  } as const;
  const scope = { workspaceId: "alpha", targetId: "dev", paneViews: [view] };
  const key = view.extensionId + "/" + view.id;
  const terminal = { open: [], selected: "terminal" };
  const scratchpad = { open: [key], selected: key };
  try {
    const store = new TargetPaneStore(root);
    expect(await store.readLayout(scope)).toEqual(terminal);
    await store.saveNote(
      { ...scope, extensionId: view.extensionId, viewId: view.id },
      "Older note",
    );
    expect(await store.readLayout(scope)).toEqual(scratchpad);
    await store.saveLayout(scope, scratchpad);
    const restarted = new TargetPaneStore(root);
    expect(await restarted.readLayout(scope)).toEqual(scratchpad);
    expect(await restarted.readLayout({ ...scope, targetId: "prod" })).toEqual(
      terminal,
    );
    expect(
      await restarted.readLayout({ ...scope, workspaceId: "beta" }),
    ).toEqual(terminal);
    expect(await restarted.readLayout({ ...scope, paneViews: [] })).toEqual(
      terminal,
    );
    const background = { ...scratchpad, selected: "terminal" };
    await restarted.saveLayout(scope, background);
    expect(await store.readLayout(scope)).toEqual(background);
    await Promise.all(
      [scratchpad, background, terminal].map((layout) =>
        store.saveLayout(scope, layout),
      ),
    );
    expect(await restarted.readLayout(scope)).toEqual(terminal);
    expect(
      await restarted.readNote({
        ...scope,
        extensionId: view.extensionId,
        viewId: view.id,
      }),
    ).toBe("Older note");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("persists the latest note across restarts and isolates workspace, target and view", async () => {
  const root = await mkdtemp(join(tmpdir(), "pane-notes-"));
  const scope = {
    workspaceId: "alpha",
    targetId: "dev",
    extensionId: "dev.opscapsule.scratchpad",
    viewId: "notes",
  };
  try {
    const store = new TargetPaneStore(root);
    await Promise.all(
      ["first", "second", "last"].map((text) => store.saveNote(scope, text)),
    );
    expect(await new TargetPaneStore(root).readNote(scope)).toBe("last");
    for (const other of [
      { workspaceId: "beta" },
      { targetId: "prod" },
      { extensionId: "dev.other" },
      { viewId: "elsewhere" },
    ]) {
      expect(await store.readNote({ ...scope, ...other })).toBe("");
    }
    const clear = store.saveNote(scope, "");
    expect(await store.readNote(scope)).toBe("");
    await clear;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
