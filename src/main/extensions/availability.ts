import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extensionIdentifierSchema } from "../../shared/extensions.js";

export interface ExtensionGrant {
  extensionId: string;
  version: string;
  manifestDigest: string;
  scope: "application";
  permission: "read-effective-author" | "sign-with-assigned-ssh-keys";
}

export class ExtensionAvailability {
  constructor(
    private readonly directory: string,
    private readonly grantFor: (id: string) => ExtensionGrant | undefined = () => undefined,
  ) {}

  private marker(id: string): string {
    return join(this.directory, extensionIdentifierSchema.parse(id) + ".disabled");
  }

  private grantDirectory(id: string): string {
    return join(this.directory, extensionIdentifierSchema.parse(id));
  }

  /** Creating the directory consumes the one-time upgrade, even on a fresh install. */
  async initializeGrant(id: string, previousManifestDigest?: string): Promise<void> {
    const grant = this.grantFor(id);
    if (!grant) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      await mkdir(this.grantDirectory(id), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
      throw error;
    }
    if (previousManifestDigest === grant.manifestDigest) {
      await this.setEnabled(id, true);
    }
  }

  async enabled(id: string): Promise<boolean> {
    const grant = this.grantFor(id);
    if (grant) {
      try {
        const saved = await readFile(join(this.grantDirectory(id), "grant.json"), "utf8");
        return grant.extensionId === id && isDeepStrictEqual(JSON.parse(saved), grant);
      } catch {
        return false;
      }
    }
    try {
      await lstat(this.marker(id));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const grant = this.grantFor(id);
    if (grant) {
      if (grant.extensionId !== id) throw new Error("Extension grant belongs to another extension");
      const directory = this.grantDirectory(id);
      const path = join(directory, "grant.json");
      if (!enabled) {
        await rm(path, { force: true });
        return;
      }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, randomUUID() + ".tmp");
      try {
        await writeFile(temporary, JSON.stringify(grant), { flag: "wx", mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
      return;
    }
    const marker = this.marker(id);
    if (enabled) {
      await rm(marker, { force: true });
    } else {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(marker, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }
}
