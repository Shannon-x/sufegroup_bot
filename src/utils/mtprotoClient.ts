import * as crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as zlib from 'node:zlib';
import { Logger } from './logger';

/**
 * MTProto client for Node, assembled from the platform-independent mtcute core.
 *
 * The ready-made `@mtcute/node` package is deliberately not used. It compiles a
 * native SQLite module, which our Alpine image has no toolchain for, to store
 * sessions we keep in memory anyway; and it installs its own SIGTERM/SIGINT
 * handlers that re-send the signal, running the bot's graceful shutdown twice.
 */

// These packages ship as ESM. import() is how a CommonJS build loads them, and
// keeps them out of memory for deployments that never use them.
const loadPackages = () =>
  Promise.all([
    import('@mtcute/core'),
    import('@mtcute/core/client.js'),
    import('@mtcute/core/utils.js'),
    import('@mtcute/wasm'),
    import('@fuman/node'),
  ]);

type Packages = Awaited<ReturnType<typeof loadPackages>>;
export type MtprotoClient = InstanceType<Packages[1]['TelegramClient']>;

/** mtcute's numeric levels: 1 error, 2 warning, 3 info and beyond. */
const LOG_LEVEL_WARN = 2;

/** Creates a client without connecting it. It must be destroyed after use. */
export async function createMtprotoClient(credentials: {
  apiId: number;
  apiHash: string;
}): Promise<MtprotoClient> {
  const [core, { TelegramClient }, { BaseCryptoProvider }, wasm, { connectTcp }] = await loadPackages();
  const logger = new Logger('MTProto');

  class CryptoProvider extends BaseCryptoProvider {
    async initialize() {
      const file = wasm.SIMD_AVAILABLE ? 'mtcute-simd.wasm' : 'mtcute.wasm';
      wasm.initSync(await readFile(require.resolve(`@mtcute/wasm/${file}`)));
    }
    sha1(data: Uint8Array) {
      return crypto.createHash('sha1').update(data).digest();
    }
    sha256(data: Uint8Array) {
      return crypto.createHash('sha256').update(data).digest();
    }
    hmacSha256(data: Uint8Array, key: Uint8Array) {
      return crypto.createHmac('sha256', key).update(data).digest();
    }
    pbkdf2(password: Uint8Array, salt: Uint8Array, iterations: number, keylen = 64, algo = 'sha512') {
      return crypto.pbkdf2Sync(password, salt, iterations, keylen, algo);
    }
    createAesCtr(key: Uint8Array, iv: Uint8Array) {
      const cipher = crypto.createCipheriv(`aes-${key.length * 8}-ctr`, key, iv);
      return { process: (data: Uint8Array) => cipher.update(data) };
    }
    createAesIge(key: Uint8Array, iv: Uint8Array) {
      return {
        encrypt: (data: Uint8Array) => wasm.ige256Encrypt(data, key, iv),
        decrypt: (data: Uint8Array) => wasm.ige256Decrypt(data, key, iv),
      };
    }
    /** Null tells the caller that compressing would not make the data small enough. */
    gzip(data: Uint8Array, maxSize: number) {
      try {
        return zlib.deflateSync(data, { maxOutputLength: maxSize });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') return null;
        throw error;
      }
    }
    gunzip(data: Uint8Array) {
      return zlib.gunzipSync(data);
    }
    inflate(data: Uint8Array, maxSize: number) {
      return zlib.inflateSync(data, { maxOutputLength: maxSize });
    }
    randomFill(buffer: Uint8Array) {
      crypto.randomFillSync(buffer);
    }
  }

  return new TelegramClient({
    ...credentials,
    storage: new core.MemoryStorage(),
    // Updates keep arriving through the Bot API.
    disableUpdates: true,
    logLevel: LOG_LEVEL_WARN,
    crypto: new CryptoProvider(),
    transport: {
      connect: async (dc, abortSignal) => {
        const connection = await connectTcp({ address: dc.ipAddress, port: dc.port }, abortSignal);
        connection.setNoDelay(true);
        connection.setKeepAlive(true);
        return connection;
      },
      packetCodec: () => new core.IntermediatePacketCodec(),
    },
    platform: {
      getDeviceModel: () => `Node.js ${process.version}`,
      getDefaultLogLevel: () => null,
      // The arguments can carry whole requests; the format string names the event.
      log: (_color, level, tag, format) =>
        level <= 1 ? logger.error(`${tag}: ${format}`) : logger.warn(`${tag}: ${format}`),
      // Nothing to save on exit: the session is meant to be forgotten.
      beforeExit: () => () => undefined,
    },
  });
}
