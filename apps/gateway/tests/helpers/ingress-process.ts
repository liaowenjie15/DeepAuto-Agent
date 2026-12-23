// B07 runs each port holder and Gateway in separate Bun processes.
import { observeOfflineWebSocket } from '../../../../packages/lark/tests/helpers/offline-websocket';
import { startGatewayRuntime } from '../../src/gateway-bootstrap';
import { runGateway } from '../../src/main';

const role = process.argv[2];
const hostname = '127.0.0.1';
const port = Number(process.env.DEEPAUTO_ACTIONS_INGRESS_PORT);
if (role === 'bun') {
  Bun.serve({
    hostname,
    port,
    development: false,
    fetch: () => new Response(null, { status: 204 }),
  });
} else if (role === 'exclusive') {
  Bun.listen({
    hostname,
    port,
    exclusive: true,
    socket: {
      open(socket) {
        socket.end();
      },
      data(socket) {
        socket.end();
      },
    },
  });
} else if (role === 'gateway' || role === 'leader' || role === 'standby') {
  observeOfflineWebSocket();
  await runGateway(async (configuration) => {
    let lease: { key: string; owner: string } | undefined;
    console.log('start');
    const runtime = await startGatewayRuntime(configuration, {
      prisma: {
        async $connect() {
          console.log('connect');
        },
        async $disconnect() {
          console.log('disconnect');
        },
      } as never,
      larkIngressLeaseStore: {
        async set(key, owner) {
          console.log('lease-attempt');
          if (role !== 'leader' || lease) return null;
          lease = { key, owner };
          return 'OK';
        },
        async eval(_script, keyCount, key, owner, ttl) {
          if (
            keyCount !== 1 ||
            !lease ||
            key !== lease.key ||
            owner !== lease.owner
          ) {
            console.log('unexpected-lease');
            return 0;
          }
          if (ttl === undefined) {
            lease = undefined;
            console.log('lease-release');
          } else {
            console.log('lease-renew');
          }
          return 1;
        },
        async quit() {
          console.log('unexpected-quit');
        },
      },
    });
    return {
      fetch: runtime.fetch,
      async close() {
        console.log('close');
        await runtime.close();
        if (lease) throw new Error('Ingress lease was not released');
        // Keep the shutdown window open for the second signal.
        await Bun.sleep(250);
      },
    };
  });
} else {
  throw new Error('Unknown listener fixture');
}
if (!process.exitCode) console.log('ready');
