import { expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { WSClient } from '@larksuiteoapi/node-sdk';
import { createFeishuClient } from '../../src/client';

test('B07 delivery needs no socket and each ingress closes once, including failed start', async () => {
  const start = spyOn(WSClient.prototype, 'start').mockResolvedValue(undefined);
  const close = spyOn(WSClient.prototype, 'close');
  const client = createFeishuClient({
    appId: 'cli_Synthetic',
    appSecret: 'synthetic',
    tenantKey: 'synthetic',
  });
  const handlers: Parameters<typeof client.start>[0] = {
    async onMessage() {},
    async onDocComment() {},
    async onCardAction() {
      return { toast: { type: 'info', content: 'synthetic' } };
    },
  };
  try {
    client.close();
    expect(start.mock.calls.length).toBe(0);
    expect(close.mock.calls.length).toBe(0);
    start.mockRejectedValueOnce(new Error('Offline start failed'));
    await expect(client.start(handlers)).rejects.toThrow(
      'Offline start failed',
    );
    expect(close.mock.calls.length).toBe(1);
    client.close();
    expect(close.mock.calls.length).toBe(1);
    await client.start(handlers);
    client.close();
    client.close();
    expect(start.mock.calls.length).toBe(2);
    expect(close.mock.calls.length).toBe(2);
  } finally {
    client.close();
    start.mockRestore();
    close.mockRestore();
  }
});

for (const entry of ['lib', 'es']) {
  test(`B07 SDK ${entry} releases its timer and pending connection on close`, () => {
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        '--no-env-file',
        join(import.meta.dir, '../helpers/sdk-shutdown.ts'),
        entry,
      ],
      env: {},
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: 4_000,
      killSignal: 'SIGKILL',
    });
    expect(Boolean(child.exitedDueToTimeout)).toBe(false);
    expect(Boolean(child.signalCode)).toBe(false);
    expect(child.exitCode).toBe(0);
    expect(child.stdout.toString().trim() === 'closed').toBe(true);
  }, 6_000);
}
