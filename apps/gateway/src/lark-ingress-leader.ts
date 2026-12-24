import { createHash, randomUUID } from 'node:crypto';

export type LarkIngressLeaseStore = {
  set(
    key: string,
    value: string,
    mode: 'PX',
    ttlMilliseconds: number,
    condition: 'NX',
  ): Promise<string | null>;
  eval(script: string, keyCount: number, ...args: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
};

export type LarkIngressRuntime = {
  start(): Promise<void>;
  close(): void;
};

export type LarkIngressLeader = {
  refresh(): Promise<void>;
  close(): Promise<void>;
};

const renewLeaseScript =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const releaseLeaseScript =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function leaseKey(input: {
  appId: string;
  tenantKey: string;
  workspaceId: string;
}): string {
  const scope = JSON.stringify([
    input.appId,
    input.tenantKey,
    input.workspaceId,
  ]);
  return `deepauto:lark-ingress:${createHash('sha256').update(scope).digest('hex')}`;
}

export async function startLarkIngressLeader(input: {
  store: LarkIngressLeaseStore;
  appId: string;
  tenantKey: string;
  workspaceId: string;
  createIngress(canAccept: () => boolean): LarkIngressRuntime;
  ownerId?: string;
  ttlMilliseconds?: number;
  renewIntervalMilliseconds?: number;
}): Promise<LarkIngressLeader> {
  const ttlMilliseconds = input.ttlMilliseconds ?? 30_000;
  const renewIntervalMilliseconds = input.renewIntervalMilliseconds ?? 10_000;
  if (
    ttlMilliseconds < 3_000 ||
    renewIntervalMilliseconds < 1_000 ||
    renewIntervalMilliseconds >= ttlMilliseconds
  ) {
    throw new Error('Lark ingress lease timing is invalid');
  }

  const key = leaseKey(input);
  const ownerId = input.ownerId ?? randomUUID();
  let accepting = false;
  let closed = false;
  let ingress: LarkIngressRuntime | undefined;
  let refreshInFlight: Promise<void> | undefined;
  let disabled = false;
  let expiresAt = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  function ownsLease(candidate: LarkIngressRuntime): boolean {
    return !closed && ingress === candidate && performance.now() < expiresAt;
  }

  function stopIngress(): void {
    clearTimeout(expiryTimer);
    accepting = false;
    const activeIngress = ingress;
    ingress = undefined;
    activeIngress?.close();
  }

  // 从发出请求时保守计时。即使 Redis 一直不返回，也必须按期停收。
  function setDeadline(deadline: number): void {
    expiresAt = deadline;
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(
      stopIngress,
      Math.ceil(deadline - performance.now()),
    );
  }

  async function releaseLease(): Promise<void> {
    if (!ingress) return;
    stopIngress();
    try {
      await input.store.eval(releaseLeaseScript, 1, key, ownerId);
    } catch {
      // 无法确认释放结果时等待 Redis 自然过期，不能删除其他实例的租约。
    }
  }

  async function refreshInternal(failOnStart: boolean): Promise<void> {
    if (closed || disabled) return;
    const starting = !ingress;
    if (!ingress) {
      const deadline = performance.now() + ttlMilliseconds;
      try {
        const acquired = await input.store.set(
          key,
          ownerId,
          'PX',
          ttlMilliseconds,
          'NX',
        );
        if (acquired !== 'OK' || closed || performance.now() >= deadline)
          return;
      } catch {
        if (failOnStart) throw new Error('Lark ingress lease is unavailable');
        return;
      }

      // 旧连接中尚未完成的回调不能借下一次持租恢复准入。
      const candidate: LarkIngressRuntime = input.createIngress(
        () => accepting && ownsLease(candidate),
      );
      ingress = candidate;
      setDeadline(deadline);
    }

    const active = ingress;
    try {
      if (starting) await active.start();
      if (!ownsLease(active)) return stopIngress();
      const deadline = performance.now() + ttlMilliseconds;
      const renewed = await input.store.eval(
        renewLeaseScript,
        1,
        key,
        ownerId,
        String(ttlMilliseconds),
      );
      if (renewed !== 1 || !ownsLease(active)) return stopIngress();
      setDeadline(deadline);
      accepting = true;
    } catch (error) {
      if (ingress !== active) return;
      if (!starting) return stopIngress();
      disabled = true;
      await releaseLease();
      if (failOnStart) throw error;
    }
  }

  async function refresh(): Promise<void> {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = refreshInternal(false).finally(() => {
      refreshInFlight = undefined;
    });
    return refreshInFlight;
  }

  await refreshInternal(true);
  const timer = setInterval(() => {
    void refresh().catch(() => undefined);
  }, renewIntervalMilliseconds);

  return {
    refresh,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      await releaseLease();
    },
  };
}
