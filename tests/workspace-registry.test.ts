import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { WorkspaceRegistry } from "../src/main/workspace-registry.js";

const temporaryDirectories: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscapsule-registry-"));
  temporaryDirectories.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("workspace registry", () => {
  it("seeds versioned manifests with multiple targets", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();

    const catalog = await registry.catalog();
    const atlas = catalog.workspaces.find(({ id }) => id === "atlas");

    expect(catalog.errors).toEqual([]);
    expect(catalog.workspaces).toHaveLength(2);
    expect(atlas?.targets.map(({ id }) => id)).toEqual([
      "development",
      "production",
    ]);
    expect(atlas?.targets[0]?.cloud?.identity).toBe("111122223333");
    expect(atlas?.targets[1]?.cloud?.identity).toBe("999900001111");
    expect(atlas?.targets[0]?.directories).toHaveLength(2);
    expect(atlas?.targets[0]?.agent).toMatchObject({
      id: "default-agent",
      adapter: "command",
      legacy: false,
    });
  });

  it("edits and deletes only the named workspace declaration and its assignments", async () => {
    const registry = new WorkspaceRegistry(await temporaryRoot());
    await registry.initialize();
    for (const id of ["atlas", "borealis"]) {
      const {manifest, revision} = await registry.document(id);
      manifest.credentials.push({id:"shared", name:"Original", kind:"provider-oauth", scope:"user"});
      manifest.inferenceCredential = "shared";
      await registry.save(id, revision, manifest);
    }
    const original = await registry.document("atlas");
    await registry.changeUserCredential("atlas", original.revision, "shared", {name:"Renamed"});
    const renamed = await registry.document("atlas");
    expect(renamed.manifest.credentials.find(r=>r.id==="shared")?.name).toBe("Renamed");
    await expect(registry.changeUserCredential("atlas", original.revision, "shared", null)).rejects.toThrow("changed on disk");
    await registry.changeUserCredential("atlas", renamed.revision, "shared", {kind:"aws-profile",sourceProfile:"demo",name:"New source"});
    const updated = await registry.document("atlas");
    const id = updated.manifest.inferenceCredential!;
    expect(id).not.toBe("shared");
    await registry.changeUserCredential("atlas", updated.revision, id, null);
    const removed = await registry.document("atlas");
    expect(removed.manifest.inferenceCredential).toBeUndefined();
    expect(removed.manifest.credentials.some(r=>r.id===id)).toBe(false);
    const other = await registry.document("borealis");
    expect(other.manifest.inferenceCredential).toBe("shared");
    expect(other.manifest.credentials.find(r=>r.id==="shared")?.name).toBe("Original");
    delete other.manifest.inferenceCredential;
    other.manifest.targets[0]!.operationalCredential = "shared";
    const saved = await registry.save("borealis",other.revision,other.manifest);
    await registry.changeUserCredential("borealis",saved.revision,"shared",null);
    expect((await registry.document("borealis")).manifest.targets[0]!.operationalCredential).toBeUndefined();
  });

  it("reports invalid manifests without hiding valid ones", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    await writeFile(
      join(registry.configDirectory, "broken.yaml"),
      "apiVersion: wrong\nkind: Workspace\n",
      "utf8",
    );

    const catalog = await registry.catalog();

    expect(catalog.workspaces).toHaveLength(2);
    expect(catalog.errors).toHaveLength(1);
    expect(catalog.errors[0]?.sourcePath).toContain("broken.yaml");
  });

  it("rejects persisted agent configuration outside managed resources", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const document = await registry.document("atlas");
    const manifest = structuredClone(document.manifest);
    manifest.metadata = { id: "unsafe-agent", name: "Unsafe Agent" };
    manifest.agentProfiles = [
      {
        id: "custom",
        name: "Custom",
        adapter: "command",
        runtime: { command: "custom-agent", args: [] },
        configuration: {
          files: [
            {
              source: "/tmp/outside.json",
              destination: ".config/custom/config.json",
            },
          ],
        },
        environment: {},
      },
    ];
    manifest.defaultAgentProfile = "custom";
    const workspaceRoot = join(registry.configDirectory, "unsafe-agent");
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(workspaceRoot, "workspace.yaml"), stringify(manifest));

    const catalog = await registry.catalog();

    expect(catalog.workspaces.some(({ id }) => id === "unsafe-agent")).toBe(false);
    expect(
      catalog.errors.some(({ message }) =>
        message.includes("outside its managed resource directory"),
      ),
    ).toBe(true);
  });

  it("does not replace a user's existing manifest with examples", async () => {
    const root = await temporaryRoot();
    const configDirectory = join(root, "config", "workspaces");
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, "existing.yaml"), "invalid: true\n");
    const registry = new WorkspaceRegistry(root);

    await registry.initialize();
    const catalog = await registry.catalog();

    expect(catalog.workspaces).toHaveLength(0);
    expect(catalog.errors).toHaveLength(1);
  });

  it("creates and atomically updates a workspace document", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const atlas = await registry.document("atlas");
    const manifest = structuredClone(atlas.manifest);
    manifest.metadata.id = "customer-platform";
    manifest.metadata.name = "Customer Platform";
    manifest.targets = manifest.targets.slice(0, 1);

    const created = await registry.create(manifest);
    expect(created.sourcePath).toBe(
      join(
        registry.configDirectory,
        "customer-platform",
        "workspace.yaml",
      ),
    );
    expect(created.revision).toHaveLength(64);

    created.manifest.metadata.description = "Edited in Workspace Studio";
    const saved = await registry.save(
      "customer-platform",
      created.revision,
      created.manifest,
    );
    expect(saved.revision).not.toBe(created.revision);
    expect(
      (await registry.document("customer-platform")).manifest.metadata
        .description,
    ).toBe("Edited in Workspace Studio");
  });

  it("uses a target agent profile override before the workspace default", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const document = await registry.document("atlas");
    document.manifest.agentProfiles.push({
      id: "opencode",
      name: "OpenCode",
      adapter: "opencode",
      runtime: { command: "opencode", args: [] },
      configuration: { files: [] },
      environment: {},
    });
    document.manifest.targets[1]!.agentProfile = "opencode";
    await registry.save("atlas", document.revision, document.manifest);

    const development = await registry.resolveTarget("atlas", "development");
    const production = await registry.resolveTarget("atlas", "production");

    expect(development.summary.agent).toMatchObject({
      id: "default-agent",
      adapter: "command",
      legacy: false,
    });
    expect(production.summary.agent).toMatchObject({
      id: "opencode",
      adapter: "opencode",
      legacy: false,
    });
  });

  it("refuses to overwrite a workspace changed outside the editor", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const document = await registry.document("atlas");
    await writeFile(
      document.sourcePath,
      `${document.yaml}\n# changed outside OpsCapsule\n`,
      "utf8",
    );

    await expect(
      registry.save("atlas", document.revision, document.manifest),
    ).rejects.toThrow("changed on disk");
  });

  it("keeps an existing workspace id stable", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const document = await registry.document("atlas");
    document.manifest.metadata.id = "renamed-atlas";

    await expect(
      registry.save("atlas", document.revision, document.manifest),
    ).rejects.toThrow("cannot be changed");
  });

  it("deletes managed workspace data without touching referenced directories", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const document = await registry.document("atlas");
    const projectPath = document.manifest.directories[0]!.path;
    const projectMarker = join(projectPath, "keep.txt");
    const statePath = join(registry.stateDirectory, "atlas", "targets", "development");
    await writeFile(projectMarker, "keep\n");
    await mkdir(statePath, { recursive: true });
    await writeFile(join(statePath, "state.json"), "{}\n");

    await registry.deleteWorkspace("atlas", document.revision);

    await expect(stat(document.sourcePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(registry.stateDirectory, "atlas"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(projectMarker, "utf8")).toBe("keep\n");
    expect((await registry.catalog()).workspaces.some(({ id }) => id === "atlas"))
      .toBe(false);
  });

  it("does not delete a workspace that changed after it was opened", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const document = await registry.document("atlas");
    await writeFile(
      document.sourcePath,
      `${document.yaml}\n# changed outside OpsCapsule\n`,
      "utf8",
    );

    await expect(
      registry.deleteWorkspace("atlas", document.revision),
    ).rejects.toThrow("changed on disk");
    expect((await registry.document("atlas")).manifest.metadata.id).toBe("atlas");
  });

  it("does not restore examples after every workspace is deleted", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    for (const workspace of (await registry.catalog()).workspaces) {
      const document = await registry.document(workspace.id);
      await registry.deleteWorkspace(workspace.id, document.revision);
    }

    await registry.initialize();

    expect((await registry.catalog()).workspaces).toEqual([]);
  });

  it("migrates a legacy flat manifest without changing relative directory meaning", async () => {
    const root = await temporaryRoot();
    const registry = new WorkspaceRegistry(root);
    await registry.initialize();
    const project = join(root, "project");
    await mkdir(project, { recursive: true });
    const atlas = await registry.document("atlas");
    const manifest = structuredClone(atlas.manifest);
    manifest.metadata = { id: "legacy", name: "Legacy" };
    manifest.targets = manifest.targets.slice(0, 1);
    manifest.directories[0]!.path = "../../project";
    const legacyPath = join(registry.configDirectory, "legacy.yaml");
    await writeFile(legacyPath, stringify(manifest));

    const before = await registry.resolveTarget("legacy", "development");
    const document = await registry.document("legacy");
    const saved = await registry.save("legacy", document.revision, document.manifest);
    const after = await registry.resolveTarget("legacy", "development");

    expect(before.defaultDirectory.path).toBe(project);
    expect(after.defaultDirectory.path).toBe(project);
    expect(saved.sourcePath).toBe(
      join(registry.configDirectory, "legacy", "workspace.yaml"),
    );
  });
});
