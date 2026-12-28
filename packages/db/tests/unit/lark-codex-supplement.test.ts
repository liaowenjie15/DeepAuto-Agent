import { expect, test } from 'bun:test';
import {
  type CodexSupplementPhase,
  type LarkSupplementState,
  PrismaClient,
} from '../../src/generated/prisma/client';
import {
  prepareLarkCodexQuestion,
  settleLarkCodexSupplements,
} from '../../src/lark-codex-supplement';

const bound = {
  executionId: 'execution',
  attemptId: 'attempt',
  run: {
    externalRunId: 73n,
    externalRunAttempt: 1,
    feishu: { workspaceId: 'workspace', appId: 'app', tenantKey: 'tenant' },
  },
  pilot: { memberId: 'owner', groupChatId: 'group' },
};
const question = {
  id: 'question',
  invocationId: 'original',
  ownerId: 'owner',
  chatType: 'GROUP',
  chatId: 'group',
  ingressSequence: 1n,
  conversationKey: 'feishu:app:tenant:group:root',
  attemptId: 'attempt',
  runId: 73n,
};
type Supplement = {
  id: string;
  instruction: string;
  supplementState: LarkSupplementState;
  active: boolean;
};

// 只模拟事务读写。轮次、取件、权限变化和终态判断均走真实实现。
function offline(initial: CodexSupplementPhase | null = 'OPEN') {
  let phase = initial;
  const messages: Supplement[] = [];
  const audit: object[] = [];
  const prisma = new PrismaClient({
    adapter: {
      provider: 'postgres',
      adapterName: 'offline',
      async connect() {
        throw new Error('禁止连接数据库');
      },
    },
  });
  const execution = {
    async findFirst({ where }: { where: { codexSupplementPhase: null } }) {
      return phase === where.codexSupplementPhase
        ? { id: bound.executionId }
        : null;
    },
    async findUniqueOrThrow() {
      return {
        codexSupplementPhase: phase,
        attempt: {
          job: {
            invocation: {
              workspaceId: 'workspace',
              larkMessage: { id: question.id, kind: 'CODEX_FEISHU_QA' },
            },
          },
        },
      };
    },
    async updateMany({
      where,
      data,
    }: {
      where: { codexSupplementPhase: CodexSupplementPhase };
      data: { codexSupplementPhase: CodexSupplementPhase };
    }) {
      if (where.codexSupplementPhase !== phase) return { count: 0 };
      phase = data.codexSupplementPhase;
      return { count: 1 };
    },
    async update({
      data,
    }: {
      data: { codexSupplementPhase: CodexSupplementPhase };
    }) {
      phase = data.codexSupplementPhase;
    },
  };
  const tx = {
    execution,
    async $queryRaw(query: TemplateStringsArray) {
      const sql = query.join(' ');
      if (sql.includes('FOR UPDATE OF j')) return [{ id: 'job' }];
      if (sql.includes('FOR UPDATE OF e')) return [{ ...question, phase }];
      if (!sql.includes('ORDER BY m."ingressSequence" FOR SHARE OF a'))
        throw new Error('未限定顺序或成员');
      return messages.filter(
        (row) =>
          row.active &&
          (row.supplementState === 'PENDING' ||
            row.supplementState === 'PROCESSING'),
      );
    },
    larkMessage: {
      async updateManyAndReturn({
        where,
        data,
      }: {
        where: {
          id?: { in?: string[]; notIn?: string[] };
          supplementState: LarkSupplementState;
        };
        data: { supplementState: LarkSupplementState };
      }) {
        expect(where).toMatchObject({
          supplementExecutionId: bound.executionId,
          supplementTargetId: { in: [question.id] },
          invocation: { workspaceId: 'workspace', source: 'FEISHU' },
        });
        const changed = messages.filter(
          (row) =>
            row.supplementState === where.supplementState &&
            (!where.id?.in || where.id.in.includes(row.id)) &&
            !where.id?.notIn?.includes(row.id),
        );
        for (const row of changed) row.supplementState = data.supplementState;
        return changed.map((row) => ({
          id: row.id,
          supplementTargetId: question.id,
        }));
      },
    },
    auditEvent: {
      async create(event: object) {
        audit.push(event);
      },
      async createMany(event: object) {
        audit.push(event);
      },
    },
  };
  const db = new Proxy(prisma, {
    get(_, key) {
      if (key === 'execution') return execution;
      if (key !== '$transaction') throw new Error('意外数据库操作');
      return (work: (client: typeof tx) => Promise<unknown>) => work(tx);
    },
  });
  return {
    db,
    audit,
    add(instruction: string) {
      const row: Supplement = {
        id: `message-${messages.length}`,
        instruction,
        supplementState: 'PENDING',
        active: true,
      };
      messages.push(row);
      return row;
    },
    phase: () => phase,
    states: () => messages.map((row) => row.supplementState),
    session: () =>
      prepareLarkCodexQuestion(db, { ...bound, action: 'session' }),
    generate: (generation?: 1 | 2, fits = true) =>
      prepareLarkCodexQuestion(db, {
        ...bound,
        action: 'generate',
        generation,
        fitsInput: () => fits,
      }),
    check: () =>
      prepareLarkCodexQuestion(db, { ...bound, action: 'after-first' }),
    settle: (
      outcome: 'completed' | 'failed' | 'reconciled',
      generation?: 1 | 2,
    ) =>
      db.$transaction((client) =>
        settleLarkCodexSupplements(
          client,
          bound.executionId,
          outcome,
          generation,
        ),
      ),
  };
}

test('同一次执行最多两轮，重放和提前成功无效，最终只消费第二轮实际包含的补充', async () => {
  const store = offline();
  const first = store.add('第一条合成补充');
  store.add('保留方案的示例');
  const invalid = store.add('已失权的补充');
  invalid.active = false;
  expect(await store.session()).toEqual({ kind: 'session', generation: 1 });
  expect(store.states()).toEqual(['PENDING', 'PENDING', 'PENDING']);
  expect(await store.generate()).toBeNull();
  expect(await store.generate(2)).toBeNull();
  expect(await store.check()).toBeNull();
  expect(await store.generate(1)).toEqual({
    kind: 'generate',
    supplements: ['第一条合成补充', '保留方案的示例'],
  });
  expect(store.states()).toEqual(['PROCESSING', 'PROCESSING', 'NOT_INCLUDED']);
  expect(await store.generate(1)).toBeNull();
  expect(await store.settle('completed', 1)).toBe(false);
  store.add('第二条合成补充');
  expect(await store.check()).toEqual({ kind: 'session', generation: 2 });
  expect(store.phase()).toBe('SECOND_READY');
  expect(await store.check()).toBeNull();
  expect(await store.settle('completed', 2)).toBe(false);
  first.active = false;
  invalid.active = true;
  expect(await store.generate(2)).toEqual({
    kind: 'generate',
    supplements: ['保留方案的示例', '第二条合成补充'],
  });
  expect(await store.generate(2)).toBeNull();
  expect(await store.settle('completed', 1)).toBe(false);
  expect(await store.settle('completed', 2)).toBe(true);
  expect(store.phase()).toBe('CLOSED');
  expect(store.states()).toEqual([
    'NOT_INCLUDED',
    'CONSUMED',
    'NOT_INCLUDED',
    'CONSUMED',
  ]);
  expect(JSON.stringify(store.audit)).not.toContain('合成补充');
});

test('无有效新增时仅交付第一轮，未协商的旧协议和不同执行身份不能领取', async () => {
  const legacy = offline(null);
  expect(await legacy.session()).toEqual({ kind: 'legacy' });
  expect(await legacy.generate()).toEqual({ kind: 'legacy' });
  expect(await legacy.generate(1)).toBeNull();
  expect(await legacy.check()).toBeNull();
  expect(await legacy.settle('completed', 1)).toBe(false);
  expect(await legacy.settle('completed')).toBe(true);
  const store = offline();
  for (const patch of [
    { attemptId: 'other' },
    { run: { ...bound.run, externalRunId: 74n } },
    { run: { ...bound.run, externalRunAttempt: 2 } },
    { pilot: { memberId: 'other', groupChatId: 'group' } },
    { pilot: { memberId: 'owner', groupChatId: 'other' } },
  ])
    expect(
      await prepareLarkCodexQuestion(store.db, {
        ...bound,
        ...patch,
        action: 'generate',
        generation: 1,
        fitsInput: () => true,
      }),
    ).toBeNull();
  store.add('有效补充');
  await store.generate(1);
  store.add('https://example.test/resource');
  expect(await store.check()).toEqual({ kind: 'final' });
  expect(await store.generate(2)).toBeNull();
  expect(await store.settle('completed')).toBe(false);
  expect(await store.settle('completed', 1)).toBe(true);
  expect(store.states()).toEqual(['CONSUMED', 'NOT_INCLUDED']);
});

test('运行中关闭试点仍可完成原问答，但未领取的补充停止投递', async () => {
  const store = offline();
  store.add('关闭前尚未领取');
  const disabled = { ...bound, pilot: undefined };
  expect(
    await prepareLarkCodexQuestion(store.db, {
      ...disabled,
      action: 'session',
    }),
  ).toEqual({ kind: 'session', generation: 1 });
  expect(
    await prepareLarkCodexQuestion(store.db, {
      ...disabled,
      action: 'generate',
      generation: 1,
      fitsInput: () => true,
    }),
  ).toEqual({ kind: 'generate', supplements: [] });
  expect(
    await prepareLarkCodexQuestion(store.db, {
      ...disabled,
      action: 'after-first',
    }),
  ).toEqual({ kind: 'final' });
  expect(await store.settle('completed', 1)).toBe(true);
  expect(store.states()).toEqual(['NOT_INCLUDED']);
});

test('输入超限、二次生成失败和对账收尾不能把已领取的补充误标为确定成功', async () => {
  const tooLarge = offline();
  tooLarge.add('未发给上游');
  expect(await tooLarge.generate(1, false)).toBeNull();
  expect(await tooLarge.settle('failed', 1)).toBe(true);
  expect(tooLarge.states()).toEqual(['NOT_INCLUDED']);
  for (const outcome of ['failed', 'reconciled'] as const) {
    const store = offline();
    store.add('首次已取');
    await store.generate(1);
    store.add('生成中收到');
    if (outcome === 'failed') {
      await store.check();
      await store.generate(2);
      expect(await store.settle('failed', 1)).toBe(false);
    }
    expect(
      await store.settle(outcome, outcome === 'failed' ? 2 : undefined),
    ).toBe(true);
    expect(store.phase()).toBe('CLOSED');
    expect(store.states()).toEqual([
      'UNKNOWN',
      outcome === 'failed' ? 'UNKNOWN' : 'NOT_INCLUDED',
    ]);
  }
});
