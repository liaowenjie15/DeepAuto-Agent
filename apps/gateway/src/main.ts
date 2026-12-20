import { GatewayListenerError, startGatewayListeners } from './actions-ingress';
import {
  ActionsIngressConfigurationError,
  loadGatewayEnvironment,
  parseGatewayConfiguration,
  type startGatewayRuntime,
} from './gateway-bootstrap';

async function main(startRuntime?: typeof startGatewayRuntime): Promise<void> {
  loadGatewayEnvironment();
  const listeners = await startGatewayListeners(
    parseGatewayConfiguration(),
    startRuntime,
  );
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void listeners
      .stop()
      .catch(() => {
        console.error('DeepAuto Gateway failed to stop');
        process.exitCode = 1;
      })
      .finally(() => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function reportStartupFailure(error: unknown) {
  if (error instanceof ActionsIngressConfigurationError)
    console.error('Gateway Actions ingress configuration is invalid');
  else if (error instanceof GatewayListenerError)
    console.error('Gateway listener failed to start');
  else console.error('DeepAuto Gateway failed to start');
  process.exitCode = 1;
}

export function runGateway(startRuntime?: typeof startGatewayRuntime) {
  return main(startRuntime).catch(reportStartupFailure);
}

if (import.meta.main) void runGateway();
