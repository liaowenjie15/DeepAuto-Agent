import { Socket } from 'node:net';
import {
  type GatewayRuntime,
  type GatewayRuntimeConfiguration,
  startGatewayRuntime,
} from './gateway-bootstrap';

const executionRoute =
  /^\/github\/actions\/executions\/[A-Za-z0-9_-]{1,128}\/(?:bootstrap|codex\/session|callback)$/;
const nativeRoute =
  /^\/github\/actions\/executions\/[A-Za-z0-9_-]{1,128}\/native\/(?:claim|responses)$/;
const responsesPath = '/codex/proxy/v1/responses';
const agentPath = '/codex/proxy/v1/feishu-agent/tool';
const officePath = '/codex/proxy/v1/lark-office/tool';

type TimeoutServer = Pick<Bun.Server<undefined>, 'timeout'>;

function forward(
  request: Request,
  server: TimeoutServer,
  path: string,
  runtime: GatewayRuntime,
) {
  if (path === responsesPath || nativeRoute.test(path))
    server.timeout(request, 120);
  if (path === officePath) server.timeout(request, 230);
  return runtime.fetch(request);
}

export function createActionsIngress(
  runtime: GatewayRuntime,
  officeEnabled: boolean,
  agentEnabled = false,
  nativeEnabled = false,
) {
  return (request: Request, server: TimeoutServer) => {
    // Match the original path, without normalizing away extra segments or
    // accepting even an empty query. The authority grants no access.
    const path = /^https?:\/\/[^/?#]+(\/[^?#]*)$/.exec(request.url)?.[1];
    if (path) {
      if (request.method === 'GET' && path === '/healthz')
        return Response.json(
          { status: 'ok' },
          {
            headers: {
              'X-DeepAuto-Ingress': 'actions-v1',
              'Cache-Control': 'no-store',
            },
          },
        );
      if (
        request.method === 'POST' &&
        (executionRoute.test(path) ||
          path === responsesPath ||
          (nativeEnabled && nativeRoute.test(path)) ||
          (agentEnabled && path === agentPath) ||
          (officeEnabled && path === officePath))
      )
        return forward(request, server, path, runtime);
    }
    return new Response(null, { status: 404 });
  };
}

export class GatewayListenerError extends Error {
  constructor() {
    super('Gateway listener failed to start');
  }
}

// A successful Bun.serve bind alone did not exclude a pre-existing Bun
// listener on macOS. Check the configured loopback endpoint without sending
// HTTP, credentials or any application data. Only a refusal permits binding.
function requireUnusedIngressPort(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    let settled = false;
    const timeout = setTimeout(() => finish(false), 1_000);
    function finish(unused: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (unused) resolve();
      else reject(new GatewayListenerError());
    }
    socket.once('connect', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      finish(error.code === 'ECONNREFUSED'),
    );
    try {
      socket.connect(port, '127.0.0.1');
    } catch {
      finish(false);
    }
  });
}

export async function startGatewayListeners(
  configuration: GatewayRuntimeConfiguration,
  startRuntime: (
    configuration: GatewayRuntimeConfiguration,
  ) => Promise<GatewayRuntime> = startGatewayRuntime,
) {
  const runtime = await startRuntime(configuration);
  const listeners: Bun.Server<undefined>[] = [];
  let stopping: Promise<void> | undefined;

  async function close() {
    const results = await Promise.allSettled(
      listeners.map(async (listener) => listener.stop(true)),
    );
    await runtime.close();
    if (results.some((result) => result.status === 'rejected'))
      throw new Error('Gateway listener failed to stop');
  }

  function stop() {
    stopping ??= close();
    return stopping;
  }

  try {
    const ingressPort = configuration.actionsIngressPort;
    // Port zero is only used by tests requesting an OS-assigned port.
    if (ingressPort) await requireUnusedIngressPort(ingressPort);
    const main = Bun.serve({
      hostname: configuration.host,
      port: configuration.port,
      reusePort: false,
      fetch(request, server) {
        return forward(request, server, new URL(request.url).pathname, runtime);
      },
    });
    listeners.push(main);
    let actions: Bun.Server<undefined> | undefined;
    if (ingressPort !== undefined) {
      actions = Bun.serve({
        // Never expose Bun's development endpoints or diagnostic pages to the tunnel.
        development: false,
        hostname: '127.0.0.1',
        port: ingressPort,
        reusePort: false,
        fetch: createActionsIngress(
          runtime,
          Boolean(configuration.appConfiguration.codexFeishuOffice),
          Boolean(configuration.appConfiguration.codexFeishu),
          Boolean(configuration.appConfiguration.codexFeishu?.native),
        ),
      });
      listeners.push(actions);
    }
    return { mainPort: main.port, actionsIngressPort: actions?.port, stop };
  } catch {
    await stop();
    throw new GatewayListenerError();
  }
}
