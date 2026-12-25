import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { AddressInfo, createServer, Server, Socket } from 'node:net';
import { createMtprotoClient, MtprotoClient } from '../src/utils/mtprotoClient';

/**
 * The client is assembled from mtcute's core and our own Node bindings, so the
 * bindings are what needs checking: a wrong primitive would only surface as
 * Telegram silently dropping the connection.
 */

/** AES-256-IGE written out from its definition, on top of plain ECB. */
function referenceIge(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  const xor = (a: Buffer, b: Buffer) => Buffer.from(a.map((byte, i) => byte ^ b[i]));
  let [previousCipher, previousPlain] = [iv.subarray(0, 16), iv.subarray(16)];
  const blocks: Buffer[] = [];
  for (let offset = 0; offset < data.length; offset += 16) {
    const plain = data.subarray(offset, offset + 16);
    const ecb = createCipheriv('aes-256-ecb', key, null).setAutoPadding(false);
    const cipher = xor(ecb.update(xor(plain, previousCipher)), previousPlain);
    blocks.push(cipher);
    [previousCipher, previousPlain] = [cipher, plain];
  }
  return Buffer.concat(blocks);
}

let client: MtprotoClient;
let bindings: any;

beforeAll(async () => {
  client = await createMtprotoClient({ apiId: 1, apiHash: 'x' });
  bindings = (client as any)._client.crypto;
  await bindings.initialize();
});
afterAll(() => client.destroy());

describe('crypto bindings', () => {
  it('encrypts and decrypts AES-IGE as MTProto defines it', () => {
    const [key, iv, data] = [randomBytes(32), randomBytes(32), randomBytes(160)];
    const ige = bindings.createAesIge(key, iv);
    const encrypted = Buffer.from(ige.encrypt(data));
    expect(encrypted.equals(referenceIge(data, key, iv))).toBe(true);
    expect(Buffer.from(ige.decrypt(encrypted)).equals(data)).toBe(true);
  });

  it('factorises, hashes and compresses', () => {
    const [p, q] = [1_000_000_007, 1_000_000_009];
    const challenge = Buffer.alloc(8);
    challenge.writeBigUInt64BE(BigInt(p) * BigInt(q));
    const factors = bindings.factorizePQ(challenge).map((f: Uint8Array) => Buffer.from(f).readUInt32BE());
    expect(factors).toEqual([p, q]);

    expect(Buffer.from(bindings.sha256(Buffer.from('a')))).toEqual(createHash('sha256').update('a').digest());
    const text = Buffer.from('mtproto '.repeat(100));
    expect(Buffer.from(bindings.inflate(bindings.gzip(text, 800), 800))).toEqual(text);
    expect(bindings.gzip(randomBytes(100), 10)).toBeNull();
  });
});

it('opens a TCP connection and starts the handshake', async () => {
  let server!: Server;
  let accepted!: Socket;
  const received = new Promise<Buffer>((resolve) => {
    server = createServer((socket) => {
      accepted = socket;
      socket.once('data', resolve);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { transport } = (client as any)._client.params;
  const { port } = server.address() as AddressInfo;
  const connection = await transport.connect({ ipAddress: '127.0.0.1', port }, new AbortController().signal);
  const codec = transport.packetCodec();
  await connection.write(await codec.tag());

  // 0xeeeeeeee announces the "intermediate" MTProto transport.
  expect([...(await received)]).toEqual([0xee, 0xee, 0xee, 0xee]);
  connection.close();
  accepted.destroy();
  server.close();
});

it('leaves process signals to the application', async () => {
  // Compared rather than expected to be zero: the test runner has handlers too.
  const before = process.listenerCount('SIGTERM');
  const another = await createMtprotoClient({ apiId: 1, apiHash: 'x' });
  await another.prepare();
  expect(process.listenerCount('SIGTERM')).toBe(before);
  await another.destroy();
});
