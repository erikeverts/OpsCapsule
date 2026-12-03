import { createHash } from "node:crypto";
import { chmod, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { assertUsableSocketPath } from "./broker.js";

// RFC 9987. Only these client operations can reach the upstream agent.
const LIST = 11,
  IDENTITIES = 12,
  SIGN = 13,
  SIGNATURE = 14,
  EXTENSION = 27;
const FAILURE = Buffer.from([5]);
const MAX_PACKET = 256 * 1024;

function uint32(value: number) {
  const result = Buffer.alloc(4);
  result.writeUInt32BE(value);
  return result;
}

function field(value: Buffer) {
  return Buffer.concat([uint32(value.length), value]);
}

class Fields {
  private offset = 0;
  constructor(private readonly packet: Buffer) {}
  number() {
    const value = this.packet.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }
  bytes() {
    const length = this.number();
    if (length > this.packet.length - this.offset)
      throw new Error("Invalid SSH agent field");
    const value = this.packet.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
  end() {
    if (this.offset !== this.packet.length)
      throw new Error("Unexpected SSH agent fields");
  }
}

class Channel {
  private readonly chunks: AsyncIterator<Buffer>;
  private remaining: Buffer = Buffer.alloc(0);
  constructor(readonly socket: Socket) {
    this.chunks = socket[Symbol.asyncIterator]();
    socket.on("error", () => socket.destroy());
    socket.setTimeout(120_000, () => socket.destroy());
  }
  private async read(length: number) {
    const result = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      if (!this.remaining.length) {
        const chunk = await this.chunks.next();
        if (chunk.done) throw new Error("SSH agent connection closed");
        this.remaining = chunk.value;
      }
      const size = Math.min(this.remaining.length, length - offset);
      this.remaining.copy(result, offset, 0, size);
      this.remaining = this.remaining.subarray(size);
      offset += size;
    }
    return result;
  }
  async receive() {
    const length = (await this.read(4)).readUInt32BE();
    if (length < 1 || length > MAX_PACKET)
      throw new Error("Invalid SSH agent packet size");
    return this.read(length);
  }
  send(payload: Buffer) {
    return new Promise<void>((resolve, reject) => {
      this.socket.write(field(payload), (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }
  async request(payload: Buffer) {
    await this.send(payload);
    return this.receive();
  }
}

function fingerprint(blob: Buffer) {
  return (
    "SHA256:" +
    createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")
  );
}

async function identities(channel: Channel) {
  const packet = await channel.request(Buffer.from([LIST]));
  if (packet[0] !== IDENTITIES)
    throw new Error("The host SSH agent declined to list keys");
  const fields = new Fields(packet.subarray(1));
  const count = fields.number();
  if (count > 2048)
    throw new Error("Unexpected number of SSH agent identities");
  const keys = Array.from({ length: count }, () => {
    const blob = fields.bytes();
    const comment = fields
      .bytes()
      .toString("utf8")
      .replace(/[\p{C}]/gu, "")
      .slice(0, 120);
    return { blob, comment, fingerprint: fingerprint(blob) };
  });
  fields.end();
  return keys;
}

export async function discoverSshKeys(hostSocket: string) {
  const channel = new Channel(createConnection(hostSocket));
  channel.socket.setTimeout(3000, () => channel.socket.destroy());
  try {
    return (await identities(channel)).map(({ fingerprint, comment }) => ({
      fingerprint,
      comment,
    }));
  } finally {
    channel.socket.destroy();
  }
}

async function filterRequest(
  request: Buffer,
  host: Channel,
  allowed: ReadonlySet<string>,
) {
  const fields = new Fields(request.subarray(1));
  switch (request[0]) {
    case LIST: {
      fields.end();
      const keys = (await identities(host)).filter((key) =>
        allowed.has(key.fingerprint),
      );
      return Buffer.concat([
        Buffer.from([IDENTITIES]),
        uint32(keys.length),
        ...keys.flatMap((key) => [
          field(key.blob),
          field(Buffer.from(key.comment)),
        ]),
      ]);
    }
    case SIGN: {
      const key = fields.bytes();
      fields.bytes(); // Data to sign. Keep host flags and confirmation constraints intact.
      fields.number();
      fields.end();
      if (!allowed.has(fingerprint(key))) return FAILURE;
      const response = await host.request(request);
      return response[0] === SIGNATURE ? response : FAILURE;
    }
    case EXTENSION: {
      // OpenSSH binds authentication to a connection. Preserve a single upstream
      // connection per client, including its cryptographically verified bindings.
      if (!fields.bytes().equals(Buffer.from("session-bind@openssh.com")))
        return FAILURE;
      const response = await host.request(request);
      return response.length === 1 && response[0] === 6 ? response : FAILURE;
    }
    default:
      return FAILURE;
  }
}

export async function startSshAgentProxy(
  path: string,
  hostPath: string,
  fingerprints: string[],
) {
  assertUsableSocketPath(path);
  const allowed = new Set(fingerprints);
  if (!allowed.size) throw new Error("No SSH keys assigned");
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = createConnection(hostPath);
    const host = new Channel(upstream);
    const capsule = new Channel(client);
    sockets.add(client);
    sockets.add(upstream);
    client.once("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => {
      sockets.delete(upstream);
      client.destroy();
    });
    void (async () => {
      while (!client.destroyed) {
        await capsule.send(
          await filterRequest(await capsule.receive(), host, allowed),
        );
      }
    })().catch(() => {
      client.destroy();
      upstream.destroy();
    });
  });
  server.maxConnections = 32;
  const listening = once(server, "listening");
  server.listen(path);
  await listening;
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      closing = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        for (const socket of sockets) socket.destroy();
      }).finally(() => rm(path, { force: true }));
    }
    return closing;
  }
  try {
    await chmod(path, 0o600);
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}
