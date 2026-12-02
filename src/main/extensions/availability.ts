import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extensionIdentifierSchema } from "../../shared/extensions.js";

/** Only an explicit disable creates state. Existing bundled installations stay usable. */
export class ExtensionAvailability {
  constructor(private readonly directory: string) {}

  private marker(id: string): string {
    return join(this.directory, extensionIdentifierSchema.parse(id) + ".disabled");
  }

  async enabled(id: string): Promise<boolean> {
    try {
      await lstat(this.marker(id));
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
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
