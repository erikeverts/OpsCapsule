/** Ordinary OpenSSH host entries supported by target manifests. Comments and
 * host aliases are retained in previously saved manifests. */
export function parseHostEntry(line: string) {
  const [hosts, type, key] = line.trim().split(/\s+/);
  if (!hosts || !type || !key || !/^(?:ssh-|ecdsa-|sk-)[\w@.-]+$/.test(type))
    return;
  const literalHosts = hosts
    .split(",")
    .every((host) => /^[a-zA-Z0-9._:[\]%-]+$/.test(host));
  const hashedHost = /^\|1\|[A-Za-z0-9+/]+=*\|[A-Za-z0-9+/]+=*$/.test(hosts);
  if (!literalHosts && !hashedHost) return;
  try {
    const blob = atob(key);
    if (
      blob.startsWith(String.fromCharCode(0, 0, 0, type.length) + type) &&
      blob.length > 4 + type.length
    ) {
      return { hosts, type, key };
    }
  } catch {
    /* Invalid public key encoding. */
  }
}

export function savedHostGroups(text: string) {
  const groups = new Map<string, Set<string>>();
  for (const line of text.split(/\r?\n/)) {
    const entry = parseHostEntry(line);
    if (!entry || line.trimStart().startsWith("#")) continue;
    const types = groups.get(entry.hosts) ?? new Set<string>();
    types.add(entry.type);
    groups.set(entry.hosts, types);
  }
  return groups;
}
