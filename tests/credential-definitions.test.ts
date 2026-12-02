import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CredentialDefinitions } from "../src/main/credentials/definitions.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "opscapsule-definitions-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("can define reusable identities before any workspace exists and reopen them", async () => {
  const path = join(directory, "definitions");
  const definitions = new CredentialDefinitions(path);
  expect(await definitions.list()).toEqual([]);
  const [aws, login] = await Promise.all([
    definitions.create({
      name: "Team",
      kind: "aws-profile",
      sourceProfile: "development",
      expectedAccountId: "123456789012",
    }),
    definitions.create({
      name: "Team",
      kind: "provider-oauth",
      providerId: "opencode",
      sourceProfile: "github-copilot",
    }),
  ]);
  expect(login.id).not.toBe(aws.id);
  expect(aws.scope).toBe("user");
  expect(login.scope).toBe("user");
  expect(new Set(await new CredentialDefinitions(path).list())).toEqual(
    new Set([aws, login]),
  );
});

it("keeps the identity for metadata edits and rotates it on source changes", async () => {
  const definitions = new CredentialDefinitions(directory);
  const fields = {
    kind: "provider-oauth",
    name: "Team",
    providerId: "opencode",
    sourceProfile: "first",
  };
  const first = await definitions.create(fields);
  const renamed = await definitions.update(first, {
    ...fields,
    name: "Renamed",
    model: "example/model",
  });
  expect(renamed.id).toBe(first.id);
  const switched = await definitions.update(renamed, {
    ...fields,
    sourceProfile: "second",
  });
  expect(switched.id).not.toBe(first.id);
  expect(await new CredentialDefinitions(directory).list()).toEqual([switched]);
  await expect(definitions.delete(first)).rejects.toThrow(
    "changed or was deleted",
  );
  await definitions.delete(switched);
  expect(await definitions.list()).toEqual([]);
});

it("refuses stale edits and invalid replacements without losing the winner", async () => {
  const definitions = new CredentialDefinitions(directory);
  const fields = { kind: "aws-profile", name: "Team", sourceProfile: "dev" };
  const first = await definitions.create(fields);
  await expect(
    definitions.update(first, { ...fields, secret: "example" }),
  ).rejects.toThrow();
  const results = await Promise.allSettled(
    ["First", "Second"].map((name) =>
      definitions.update(first, { ...fields, name }),
    ),
  );
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  expect((await definitions.list())[0]?.name).toBe("First");
  await expect(
    definitions.delete({ ...first, id: "../example" }),
  ).rejects.toThrow();
});

it("rejects secrets and requests to choose a storage identity or scope", async () => {
  const definitions = new CredentialDefinitions(directory);
  const fields = {
    name: "Team",
    kind: "aws-profile",
    sourceProfile: "development",
  };
  for (const extra of [
    { secret: "example" },
    { id: "../example" },
    { scope: "target" },
  ]) {
    await expect(definitions.create({ ...fields, ...extra })).rejects.toThrow();
  }
  expect(await definitions.list()).toEqual([]);
});
