import {
  loadGatewayEnvironment,
  parseGatewayConfiguration,
  startGatewayRuntime,
} from './gateway-bootstrap';

async function main(): Promise<void> {
  loadGatewayEnvironment();
  const configuration = parseGatewayConfiguration();
  const runtime = await startGatewayRuntime(configuration);
  const server = Bun.serve({
    fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === '/codex/proxy/v1/responses') server.timeout(request, 120);
      if (path === '/codex/proxy/v1/lark-office/tool')
        server.timeout(request, 230);
      return runtime.fetch(request);
    },
    hostname: configuration.host,
    port: configuration.port,
  });
  let stopping = false;

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.stop(true);
    await runtime.close();
  };

  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}

void main().catch(() => {
  console.error('DeepAuto Gateway failed to start');
  process.exitCode = 1;
});
