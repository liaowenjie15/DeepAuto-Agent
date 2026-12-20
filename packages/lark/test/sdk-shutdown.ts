// Run in a fresh process so that an SDK timer left behind after close fails
// the parent test. Never use real credentials or the SDK's network bootstrap.
import type * as SDK from '@larksuiteoapi/node-sdk';

const entry =
  process.argv[2] === 'es'
    ? '@larksuiteoapi/node-sdk/es/index.js'
    : '@larksuiteoapi/node-sdk/lib/index.js';
const sdk: typeof SDK = await import(entry);
const logger = {
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
};
const eventDispatcher = new sdk.EventDispatcher({ logger });
let calls = 0;
let reconnects = 0;
let aborts = 0;
let received = false;
let disconnected = false;

async function waitFor(condition: () => boolean) {
  const deadline = performance.now() + 1_500;
  while (!condition()) {
    if (performance.now() >= deadline)
      throw new Error('SDK handshake observation timed out');
    await Bun.sleep(5);
  }
}

// Hold a handshake open on a private loopback socket. No bytes are recorded.
const holder = Bun.listen({
  hostname: '127.0.0.1',
  port: 0,
  exclusive: true,
  socket: {
    data() {
      received = true;
    },
    close() {
      disconnected = true;
    },
  },
});
const options: ConstructorParameters<typeof SDK.WSClient>[0] = {
  appId: `cli_${'0'.repeat(16)}`,
  appSecret: 'synthetic',
  logger,
  onReconnecting() {
    reconnects++;
  },
  httpInstance: {
    async request({ signal }: { signal: AbortSignal }) {
      calls++;
      if (calls === 1) {
        return new Promise((_, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborts++;
              reject(new Error('Synthetic cancellation'));
            },
            { once: true },
          );
        });
      }
      return {
        code: 0,
        data: {
          URL: `ws://127.0.0.1:${holder.port}/`,
          ClientConfig: {
            PingInterval: 60,
            ReconnectNonce: 0,
            ReconnectInterval: 1,
            ReconnectCount: 1,
          },
        },
      };
    },
  } as never,
};
const cold = new sdk.WSClient(options);
cold.close();
cold.close();
const client = new sdk.WSClient(options);
try {
  await client.start({ eventDispatcher });
  client.close();
  await Bun.sleep(0);
  if (aborts !== 1 || client.getConnectionStatus().state !== 'idle')
    throw new Error('SDK configuration request survived shutdown');
  await client.start({ eventDispatcher });
  await waitFor(() => received);
  client.close();
  await waitFor(() => disconnected);
  if (
    client.getConnectionStatus().state !== 'idle' ||
    calls !== 2 ||
    reconnects !== 0
  )
    throw new Error('SDK handshake resumed after shutdown');
} finally {
  client.close();
  holder.stop(true);
}
console.log('closed');
