import { expect } from 'bun:test';
import { agent, answer, type ExecutionFixture } from './unified-execution';
import { runnerGateway } from './unified-gateway';

type Gateway = ReturnType<typeof runnerGateway>;
type Session = Awaited<ReturnType<Gateway['session']>>;
const help = { name: 'cli_help', arguments: { command: 'docs +fetch' } };

async function referenceText(session: Session, call: unknown) {
  const response = await session.reference(call);
  expect(response.status).toBe(200);
  const payload: unknown = await response.json();
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('text' in payload) ||
    typeof payload.text !== 'string'
  )
    throw new Error('Missing reference result');
  return payload.text;
}

// 仅使用合成的模型调用与项目自带的说明，不把运行脚本提供的消息或工具定义转给模型。
export async function verifyReferenceSteps(
  f: ExecutionFixture,
  gateway: Gateway,
  session: Session,
  attemptId: string,
) {
  for (const call of [
    { name: 'lark_cli', arguments: { args: ['docs', '+fetch'] } },
    { name: 'lark_batch', arguments: { queries: [] } },
    { ...help, workspaceId: 'other' },
    { ...help, arguments: { command: 'docs', actorId: 'other' } },
    { ...help, arguments: { command: 'docs +fetch --doc=other' } },
    { name: 'read_skill', arguments: { path: 'lark-doc/../../other.md' } },
  ])
    expect((await session.reference(call)).status).toBe(400);
  const history: unknown[] = [];
  for (const call of [
    { name: 'read_skill', arguments: { path: 'lark-doc/SKILL.md' } },
    help,
    ...['docs', 'drive', 'wiki', 'sheets', 'task', 'calendar'].map(
      (command) => ({
        name: 'cli_help',
        arguments: { command },
      }),
    ),
  ]) {
    const text = await referenceText(session, call);
    expect(text.length).toBeGreaterThan(100);
    expect((await session.reference(call)).status).toBe(403);
    expect(
      (
        await gateway.request('codex/session', {
          attemptId,
          completedGeneration: 1,
        })
      ).status,
    ).toBe(409);
    const id = `call_${history.length}`;
    const item = {
      type: 'function_call',
      call_id: id,
      name: `mcp__office__${call.name}`,
      arguments: JSON.stringify(call.arguments),
    };
    const output = { type: 'function_call_output', call_id: id, output: text };
    expect(
      (
        await session.model([
          ...history,
          item,
          { ...output, output: 'replaced' },
        ])
      ).status,
    ).toBe(403);
    history.push(item, output);
    expect((await session.model(history)).status).toBe(200);
    expect((await session.model(history)).status).toBe(403);
  }
  const receipts = await f.prisma.auditEvent.findMany({
    where: { attemptId, action: 'lark.codex_agent_tool' },
    select: { metadata: true },
  });
  expect(receipts).toHaveLength(8);
  expect((await session.reference(help)).status).toBe(403);
  expect(JSON.stringify(receipts)).not.toContain('docs +fetch');
  expect(JSON.stringify(receipts)).not.toContain('SKILL.md');
  expect(gateway.calls.safe).toBe(true);
  expect(gateway.calls.model).toBe(9);
  expect(gateway.calls.offeredTools).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 0]);
  expect(gateway.calls.writes).toBe(0);
  expect(
    await (
      await gateway.request('codex/session', {
        attemptId,
        completedGeneration: 1,
      })
    ).json(),
  ).toEqual({ final: true });
  expect((await session.reference(help)).status).toBe(403);
  return {
    version: agent.callback,
    attemptId,
    generation: 1,
    result: { status: 'COMPLETED', answerText: answer },
  };
}

export async function verifyAgentSupplement(f: ExecutionFixture) {
  const root = crypto.randomUUID();
  const jobId = await f.submit(agent, root);
  const { executionId, attemptId } = await f.dispatch(jobId);
  if (!executionId || !attemptId) throw new Error('Missing execution');
  const gateway = runnerGateway(f, executionId);
  expect((await gateway.bootstrap()).status).toBe(200);
  const first = await gateway.session();
  expect((await first.reference(help)).status).toBe(403);
  expect((await first.model()).status).toBe(200);
  const next = crypto.randomUUID();
  const firstHelp = await referenceText(first, help);
  await f.receive(next, '请补充说明必填参数。', true, f.prisma, root);
  const child = await f.message(next);
  expect(child.kind).toBe('SUPPLEMENT');
  expect(child.invocation.job).toBeNull();
  const history = [
    {
      type: 'function_call',
      call_id: 'help',
      namespace: 'mcp__office',
      name: help.name,
      arguments: JSON.stringify(help.arguments),
    },
    {
      type: 'function_call_output',
      call_id: 'help',
      output: [
        { type: 'input_text', text: 'Wall time: 0.123 seconds\nOutput:' },
        { type: 'input_text', text: firstHelp },
      ],
    },
  ];
  expect((await first.model(history)).status).toBe(200);
  const state = () =>
    f.prisma.larkMessage.findUniqueOrThrow({
      where: { id: child.id },
      select: { supplementState: true, supplementExecutionId: true },
    });
  expect(await state()).toEqual({
    supplementState: 'PENDING',
    supplementExecutionId: executionId,
  });
  const second = await gateway.session({ attemptId, completedGeneration: 1 });
  expect((await first.reference(help)).status).toBe(403);
  expect((await second.model(history)).status).toBe(403);
  expect((await second.model()).status).toBe(200);
  expect(await state()).toEqual({
    supplementState: 'PROCESSING',
    supplementExecutionId: executionId,
  });
  const result = {
    version: agent.callback,
    attemptId,
    generation: 2,
    result: { status: 'COMPLETED', answerText: answer },
  };
  expect(
    (await gateway.request('callback', { ...result, generation: 1 })).status,
  ).toBe(409);
  expect(await referenceText(second, help)).toBe(firstHelp);
  expect((await gateway.request('callback', result)).status).toBe(409);
  expect((await second.model(history)).status).toBe(200);
  expect(gateway.calls.userMessages).toEqual([1, 1, 2, 2]);
  expect(gateway.calls.offeredTools).toEqual([2, 2, 2, 2]);
  expect(
    (
      await gateway.request('callback', {
        ...result,
        result: { status: 'COMPLETED', answerText: '凭据：合成占位内容' },
      })
    ).status,
  ).toBe(400);
  expect((await gateway.request('callback', result)).status).toBe(202);
  expect(await state()).toEqual({
    supplementState: 'CONSUMED',
    supplementExecutionId: executionId,
  });
  expect(gateway.calls.safe).toBe(true);
  expect((await second.reference(help)).status).toBe(403);
}
