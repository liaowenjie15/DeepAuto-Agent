import { expect, mock, test, vi } from 'bun:test';
import {
  type LarkIngressLeaseStore,
  startLarkIngressLeader,
} from '../../src/lark-ingress-leader';

function createStore(values: Array<string | number | null>) {
  return {
    set: mock(async () => values.shift() as string | null),
    eval: mock(async () => values.shift()),
    quit: mock(async () => undefined),
  } as LarkIngressLeaseStore;
}

const scope = {
  appId: 'cli_test_app',
  tenantKey: 'tenant_test',
  workspaceId: 'workspace-1',
  ownerId: 'gateway-1',
  ttlMilliseconds: 3_000,
  renewIntervalMilliseconds: 1_000,
};

test('starts ingress only after it owns and confirms the lease', async () => {
  const store = createStore(['OK', 1, 1]);
  let canAccept: (() => boolean) | undefined;
  let acceptedWhileStarting = true;
  const ingress = {
    start: mock(async () => {
      acceptedWhileStarting = canAccept?.() ?? true;
    }),
    close: mock(),
  };
  const leader = await startLarkIngressLeader({
    ...scope,
    store,
    createIngress: (accept) => {
      canAccept = accept;
      return ingress;
    },
  });

  expect(ingress.start).toHaveBeenCalledTimes(1);
  expect(acceptedWhileStarting).toBe(false);
  expect(canAccept?.()).toBe(true);

  await leader.refresh();
  expect(store.eval).toHaveBeenCalledTimes(2);

  await leader.close();
  expect(ingress.close).toHaveBeenCalledTimes(1);
  expect(canAccept?.()).toBe(false);
});

test('stops accepting messages immediately after losing the lease', async () => {
  const store = createStore(['OK', 1, 0, 0]);
  let canAccept: (() => boolean) | undefined;
  const ingress = { start: mock(async () => undefined), close: mock() };
  const leader = await startLarkIngressLeader({
    ...scope,
    store,
    createIngress: (accept) => {
      canAccept = accept;
      return ingress;
    },
  });

  await leader.refresh();

  expect(ingress.close).toHaveBeenCalledTimes(1);
  expect(canAccept?.()).toBe(false);
  await leader.close();
});

test('续租悬挂时到期停收，迟到的成功和重新持租都不能恢复旧入口', async () => {
  vi.useFakeTimers();
  const renewal = Promise.withResolvers<number>();
  const gates: (() => boolean)[] = [];
  const close = mock();
  const evaluate = mock(async () => 1)
    .mockResolvedValueOnce(1)
    .mockReturnValueOnce(renewal.promise);
  try {
    const leader = await startLarkIngressLeader({
      ...scope,
      store: { ...createStore(['OK', 'OK']), eval: evaluate },
      createIngress(accept) {
        gates.push(accept);
        return { start: async () => {}, close };
      },
    });
    const pending = leader.refresh();
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(gates.map((accept) => accept())).toEqual([true]);

    vi.advanceTimersByTime(scope.ttlMilliseconds);
    expect(gates.map((accept) => accept())).toEqual([false]);
    expect(close).toHaveBeenCalledTimes(1);
    renewal.resolve(1);
    await pending;
    expect(gates.map((accept) => accept())).toEqual([false]);

    await leader.refresh();
    expect(gates.map((accept) => accept())).toEqual([false, true]);
    await leader.close();
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

test('keeps a standby gateway from creating a Feishu ingress', async () => {
  const store = createStore([null]);
  const createIngress = mock();
  const leader = await startLarkIngressLeader({
    ...scope,
    store,
    createIngress,
  });

  expect(createIngress).not.toHaveBeenCalled();
  await leader.close();
  expect(store.eval).not.toHaveBeenCalled();
});

test('fails closed when the lease backend is unavailable at startup', async () => {
  const store = {
    set: mock(async () => {
      throw new Error('Redis connection failed');
    }),
    eval: mock(),
    quit: mock(),
  } as LarkIngressLeaseStore;
  const createIngress = mock();

  await expect(
    startLarkIngressLeader({ ...scope, store, createIngress }),
  ).rejects.toThrow('Lark ingress lease is unavailable');
  expect(createIngress).not.toHaveBeenCalled();
});
