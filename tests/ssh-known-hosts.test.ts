import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  lookupKnownHosts,
  readKnownHostsFile,
} from "../src/main/extensions/ssh-known-hosts.js";
import { savedHostGroups } from "../src/shared/ssh-known-hosts.js";

function publicKey(byte: number) {
  return Buffer.concat([
    Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0\x20", "binary"),
    Buffer.alloc(32, byte),
  ]).toString("base64");
}

it("offers literal hosts and imports only pins for the selected hostname and port", () => {
  const pin = "ssh-ed25519 " + publicKey(1);
  const revoked = "ssh-ed25519 " + publicKey(2);
  const text = [
    "# fixture",
    "dev.example,other.example " + pin + " comment",
    "[dev.example]:2222 ssh-ed25519 " + publicKey(3),
    "dev.example " + revoked,
    "@revoked *.example " + revoked,
    "@cert-authority ca.example " + pin,
    "*.internal,!machine.internal " + pin,
    "broken.example ssh-ed25519 invalid",
  ].join("\n");
  expect(lookupKnownHosts(text).names.sort()).toEqual([
    "[dev.example]:2222",
    "dev.example",
    "other.example",
  ]);
  expect(lookupKnownHosts(text, "DEV.example").entries).toEqual([
    "dev.example " + pin,
  ]);
  expect(lookupKnownHosts(text, "dev.example:2222").entries).toEqual([
    "[dev.example]:2222 ssh-ed25519 " + publicKey(3),
  ]);
  expect(lookupKnownHosts(text, "machine.internal").entries).toEqual([]);
  expect(lookupKnownHosts(text, "unknown.example").entries).toEqual([]);
});

it("resolves hashed OpenSSH pins only on an exact host and port match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-host-picker-"));
  const host = "[git.example]:2022";
  const salt = Buffer.alloc(20, 7);
  const hash = createHmac("sha1", salt).update(host).digest("base64");
  const field = "|1|" + salt.toString("base64") + "|" + hash;
  const pin = "ssh-ed25519 " + publicKey(4);
  try {
    const path = join(dir, "known_hosts");
    await writeFile(path, field + " " + pin);
    expect(await readKnownHostsFile(path)).toEqual({ names: [], entries: [] });
    expect((await readKnownHostsFile(path, "git.example")).entries).toEqual([]);
    expect(
      (await readKnownHostsFile(path, "git.example:2022")).entries,
    ).toEqual([host + " " + pin]);
    expect([...savedHostGroups(field + " " + pin).keys()]).toEqual([field]);
    await expect(readKnownHostsFile(path, "../bad")).rejects.toThrow(
      "hostname",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
