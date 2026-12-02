import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExtensionAvailability } from "../src/main/extensions/availability.js";
import {
  createGitIdentitySession,
  gitIdentityExtension,
  GIT_IDENTITY_EXTENSION_ID as id,
  LEGACY_GIT_IDENTITY_DIGEST,
} from "../src/main/extensions/git-identity.js";
import { createBuiltInExtensionHost } from "../src/main/extensions/built-ins.js";
import { BuiltInExtensionHost } from "../src/main/extensions/host.js";
import { cleanupWorkspaceRuntime, createWorkspaceRuntime } from "../src/main/runtime-directory.js";
import { checkTargetReadiness } from "../src/main/target-readiness.js";
import { WorkspaceRegistry } from "../src/main/workspace-registry.js";

describe("bundled Git identity", () => {
  const host = createBuiltInExtensionHost();
  let directory: string;
  let availability: ExtensionAvailability;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "opscapsule-git-extension-"));
    availability = new ExtensionAvailability(directory, key => host.grantFor(key));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("requires the effective-author permission for a provider and its application preference", () => {
    const manifest = host.inventory([]).find(entry => entry.id === id);
    expect(manifest?.permissions.capsule).toEqual([]);
    const bundled = gitIdentityExtension.manifest as Record<string, unknown>;
    expect(() => new BuiltInExtensionHost([{
      ...gitIdentityExtension, manifest: { ...bundled, permissions: {} },
    }])).toThrow("effective-author permission");
    expect(() => new BuiltInExtensionHost([{
      ...gitIdentityExtension, gitIdentity: undefined,
    }])).toThrow("effective-author permission");
  });

  it("keeps a fresh install opted out across restarts and the control discoverable", async () => {
    await availability.initializeGrant(id);
    await availability.initializeGrant(id, LEGACY_GIT_IDENTITY_DIGEST);
    expect(await availability.enabled(id)).toBe(false);
    expect(host.inventory([]).find(entry => entry.id === id)).toMatchObject({
      requiresGrant: true,
      contributions: expect.arrayContaining([expect.objectContaining({
        scope: "application", control: expect.objectContaining({ preference: "inheritHostGitConfig" }),
      })]),
    });
  });

  it("carries an existing policy forward once and respects revocation or a changed manifest", async () => {
    await availability.initializeGrant(id, LEGACY_GIT_IDENTITY_DIGEST);
    expect(await availability.enabled(id)).toBe(true);
    const grant = host.grantFor(id)!;
    for (const change of [{ version: "2.0.0" }, { manifestDigest: "new-digest" }]) {
      const updated = new ExtensionAvailability(directory, () => ({ ...grant, ...change }));
      expect(await updated.enabled(id)).toBe(false);
    }
    await availability.setEnabled(id, false);
    await availability.initializeGrant(id, LEGACY_GIT_IDENTITY_DIGEST);
    expect(await availability.enabled(id)).toBe(false);
    await availability.setEnabled(id, true);
    expect(await availability.enabled(id)).toBe(true);
    await writeFile(join(directory, id, "grant.json"), "{");
    expect(await availability.enabled(id)).toBe(false);
  });

  it("launches with a Git shim and skips all author reads when disabled, even with a workspace opt-in", async () => {
    const registry = new WorkspaceRegistry(directory);
    await registry.initialize();
    const target = await registry.resolveTarget("atlas", "development");
    target.workspace.manifest.git.inheritHostConfig = "enabled";
    const inspect = vi.fn(async () => ({
      executable: "/usr/bin/git", global: { name: "Operator", email: "op@example.test" }, repositories: [],
    }));
    const provider = new BuiltInExtensionHost([{
      ...gitIdentityExtension,
      gitIdentity: (target, preference) => createGitIdentitySession(target, preference, inspect),
    }]);
    const activate = () => provider.gitIdentityFor(target, false, key => availability.enabled(key));
    const gitIdentity = await activate();
    const report = await checkTargetReadiness(target, undefined, undefined, { gitIdentity });
    expect(report.checks.some(check => check.id === "git-identity")).toBe(false);
    const runtime = await createWorkspaceRuntime(directory, "without-author", target, undefined, {
      gitIdentity, resolveHostGitExecutable: async () => "/usr/bin/git",
    });
    try {
      expect(runtime.gitConfig).toBeUndefined();
      expect(runtime.gitExecutable).toBe("/usr/bin/git");
      expect(inspect).not.toHaveBeenCalled();
    } finally {
      await cleanupWorkspaceRuntime(runtime);
    }
    await availability.setEnabled(id, true);
    const enabled = await activate();
    expect((await enabled!.readiness()).status).toBe("pass");
    expect(inspect).toHaveBeenCalledWith(target.directories);
    inspect.mockClear();
    target.workspace.manifest.git.inheritHostConfig = "disabled";
    const optedOut = await provider.gitIdentityFor(target, true, key => availability.enabled(key));
    expect((await optedOut!.readiness()).detail).toContain("disabled");
    expect(await optedOut!.prepare(directory)).toEqual({});
    expect(inspect).not.toHaveBeenCalled();
  });
});
