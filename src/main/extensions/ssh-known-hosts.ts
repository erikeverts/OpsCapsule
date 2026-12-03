import { createHmac } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { parseHostEntry } from "../../shared/ssh-known-hosts.js";

export function normalizeSshHost(input: string) {
  const name = input.trim().toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(name);
  const simple =
    isIP(name) === 6 ? undefined : /^([^:]+)(?::(\d+))?$/.exec(name);
  const host = bracketed?.[1] ?? simple?.[1] ?? name;
  const port = Number(bracketed?.[2] ?? simple?.[2] ?? 22);
  if (
    !(isIP(host) || /^[a-z0-9_][a-z0-9._-]{0,252}$/.test(host)) ||
    port < 1 ||
    port > 65535
  )
    throw new Error("Enter a hostname or a hostname and port.");
  return port === 22 ? host : `[${host}]:${port}`;
}

/** Read public pins only. A negative marker is never converted into trust.
 * Discard a revoked key everywhere in the source, including under aliases. */
export function lookupKnownHosts(text: string, query?: string) {
  const host = query === undefined ? undefined : normalizeSshHost(query);
  const names = new Set<string>();
  const entries = new Set<string>();
  const lines = text.split(/\r?\n/);
  const revoked = new Set<string>();
  for (const line of lines) {
    const [marker, , , key] = line.trim().split(/\s+/, 4);
    if (marker === "@revoked" && key)
      revoked.add(Buffer.from(key, "base64").toString("base64"));
  }
  for (const line of lines) {
    const entry = parseHostEntry(line);
    if (
      !entry ||
      revoked.has(Buffer.from(entry.key, "base64").toString("base64"))
    )
      continue;
    for (const alias of entry.hosts.split(",")) {
      if (alias.startsWith("|1|")) {
        if (!host) continue;
        const [, , salt, mac] = alias.split("|");
        const hash = createHmac("sha1", Buffer.from(salt!, "base64"))
          .update(host)
          .digest("base64");
        if (hash !== mac) continue;
      } else {
        let name: string;
        try {
          name = normalizeSshHost(alias);
        } catch {
          continue;
        }
        names.add(name);
        if (!host || name !== host) continue;
      }
      entries.add(`${host} ${entry.type} ${entry.key}`);
    }
  }
  return { names: host ? [] : [...names].sort(), entries: [...entries] };
}

export async function readKnownHostsFile(path: string, query?: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    const limit = 4 * 1024 * 1024;
    if (!info.isFile() || info.size > limit)
      throw new Error("Choose a known_hosts file under 4 MiB.");
    const data = Buffer.alloc(info.size + 1);
    let bytes = 0;
    while (bytes < data.length) {
      const result = await file.read(data, bytes, data.length - bytes, bytes);
      if (!result.bytesRead) break;
      bytes += result.bytesRead;
    }
    if (bytes > info.size)
      throw new Error("The known_hosts file changed. Try again.");
    return lookupKnownHosts(data.toString("utf8", 0, bytes), query);
  } finally {
    await file.close();
  }
}
