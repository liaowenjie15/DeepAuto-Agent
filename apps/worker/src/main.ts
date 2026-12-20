import {
  loadWorkerEnvironment,
  parseWorkerConfiguration,
  startWorkerRuntime,
} from './worker-bootstrap';

export function runWorker(startRuntime = startWorkerRuntime): void {
  loadWorkerEnvironment();
  const runtime = startRuntime(parseWorkerConfiguration());
  let stopping = false;

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await runtime.close();
    } catch {
      console.error('DeepAuto Worker failed to stop');
      process.exitCode = 1;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  };

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (import.meta.main) {
  try {
    runWorker();
  } catch {
    console.error('DeepAuto Worker failed to start');
    process.exitCode = 1;
  }
}
