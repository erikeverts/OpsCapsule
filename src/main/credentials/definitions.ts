import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  credentialReferenceSchema,
  newCredentialDefinitionSchema,
  credentialEditSchema,
  type CredentialReference,
  type CredentialEdit,
} from "../../shared/credentials.js";
import { identifierFromName } from "../../shared/identifiers.js";

function credentialId(name: string) {
  return (
    identifierFromName(name, "credential").slice(0, 26).replace(/-+$/, "") +
    "-" +
    randomUUID()
  );
}

export function editedReference(
  previous: CredentialReference,
  fields: CredentialEdit,
): CredentialReference {
  if (!("kind" in fields))
    return { ...previous, ...fields, model: fields.model };
  const sameSource =
    previous.kind === fields.kind &&
    previous.fingerprint === (fields.kind === "ssh-agent" ? fields.fingerprint : undefined) &&
    previous.sourceProfile === ("sourceProfile" in fields ? fields.sourceProfile : undefined) &&
    previous.providerId ===
      (fields.kind === "provider-oauth" ? fields.providerId : undefined) &&
    previous.expectedAccountId ===
      (fields.kind === "aws-profile" ? fields.expectedAccountId : undefined);
  return credentialReferenceSchema.parse({
    ...fields,
    scope: previous.scope,
    id: sameSource ? previous.id : credentialId(fields.name),
  });
}

export class CredentialDefinitions {
  private pendingMutation = Promise.resolve();

  constructor(private readonly directory: string) {}

  async create(input: unknown) {
    const fields = newCredentialDefinitionSchema.parse(input);
    const id = credentialId(fields.name);
    const reference = credentialReferenceSchema.parse({
      ...fields,
      id,
      scope: "user",
    });
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return this.write(join(this.directory, id + ".json"), reference);
  }

  private async write(destination: string, reference: CredentialReference) {
    const temporary = destination + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify(reference), {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    return reference;
  }

  // Originals stay at their existing paths. A source change rotates the broker
  // identity inside the file so existing workspace copies keep their own login.
  update(expected: unknown, input: unknown) {
    return this.mutate(expected, async (path, previous) => {
      const fields = credentialEditSchema.parse(input);
      return this.write(path, editedReference(previous, fields));
    });
  }

  delete(expected: unknown) {
    return this.mutate(expected, (path) => rm(path));
  }

  private mutate<T>(
    input: unknown,
    operation: (path: string, previous: CredentialReference) => Promise<T>,
  ) {
    const action = this.pendingMutation.then(async () => {
      const expected = credentialReferenceSchema.parse(input);
      const record = (await this.records()).find(
        ({ reference }) => reference.id === expected.id,
      );
      if (
        !record ||
        JSON.stringify(record.reference) !== JSON.stringify(expected)
      ) {
        throw new Error(
          "The credential definition changed or was deleted. Reopen Credentials to refresh it.",
        );
      }
      return operation(record.path, record.reference);
    });
    this.pendingMutation = action.then(
      () => {},
      () => {},
    );
    return action;
  }

  async list() {
    await this.pendingMutation;
    return (await this.records()).map((record) => record.reference);
  }

  private async records() {
    const files = await readdir(this.directory).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    return Promise.all(
      files
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map(async (name) => {
          const path = join(this.directory, name);
          try {
            return {
              path,
              reference: credentialReferenceSchema.parse(
                JSON.parse(await readFile(path, "utf8")),
              ),
            };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT")
              return undefined;
            throw error;
          }
        }),
    ).then((records) => records.filter((record) => record !== undefined));
  }
}
