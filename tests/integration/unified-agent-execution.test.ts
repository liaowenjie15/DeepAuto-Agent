import { afterAll, expect, test } from 'bun:test';
import { executeQueuedGitHubActionsJob } from '../../apps/worker/src/execute-job';
import { processExecutionControl } from '../../apps/worker/src/execution-control';
import { startGitHubActionsExecutionReconciler } from '../../apps/worker/src/github-actions-execution-reconciler';
import { createGitHubActionsQueueProcessor } from '../../apps/worker/src/github-actions-queue-processor';
import {
  createAdmittedSnapshot,
  createExecutionCapabilitySnapshot,
  repositoryAnalysisBudgetDefaults,
  resolveExecutionCapability,
  resolveQueuedExecution,
} from '../../packages/contracts/src';
import {
  acceptExecutionCallbackByExecutionId,
  analysisAAD,
  beginJobAttempt,
  consumeExecutionBootstrapCapability,
  createExecutionBootstrapCapability,
  createLarkRepositoryAnalysis,
  createOrGetInvocationJob,
  createOrGetLarkMessage,
  enqueueCodexSmoke,
  getQueuedExecutionAuthority,
  getQueuedExecutionJob,
  Prisma,
  type PrismaClient,
  reconcileExpiredExecutionBootstraps,
  releaseConversationClaim,
  requestJobCancellation,
  startExecution,
  startQueuedJobExecution,
  tryClaimConversation,
} from '../../packages/db/src';
import { GitHubRequestError } from '../../packages/github/dist/index.js';
import {
  executionMatrix,
  type ExpectedExecution,
  syntheticRepository,
} from '../fixtures/execution-matrix';
import {
  analysis,
  answer,
  code,
  db,
  eventually,
  type ExecutionFixture,
  executionFixture,
  fixedCommit,
  office,
  qa,
  question,
  redis,
  smoke,
} from '../fixtures/unified-execution';
import { prepareOfficeGrant, runnerGateway } from '../fixtures/unified-gateway';

afterAll(async () => {
  await redis.quit();
  await db.$disconnect();
});

function isolated(
  name: string,
  body: (fixture: ExecutionFixture) => Promise<void>,
) {
  test(name, async () => {
    const f = await executionFixture();
    try {
      await body(f);
    } finally {
      await f.cleanup();
    }
  }, 30_000);
}

async function claimed(
  f: ExecutionFixture,
  jobId: string,
  row: ExpectedExecution,
) {
  const job = await f.stored(jobId);
  const attempt = job.attempts[0];
  const execution = attempt?.execution;
  if (!execution?.callbackClaim || !attempt || !execution.bootstrapExpiresAt)
    throw new Error('Missing atomic execution or callback claim');
  expect(job.currentAttemptNumber).toBe(1);
  expect(job.attempts).toHaveLength(1);
  expect([job.status, attempt.status, execution.status]).toEqual([
    'RUNNING',
    'RUNNING',
    'RUNNING',
  ]);
  expect(job.capabilityId).toBe(row.id);
  expect(job.capabilityPolicyHash).toBe(row.policyHash);
  expect(job.invocation.repositoryId).toBe(
    syntheticRepository(row).repositoryId,
  );
  expect(execution.capabilityId).toBe(job.capabilityId);
  expect(execution.capabilityPolicyHash).toBe(job.capabilityPolicyHash);
  expect(execution.capabilityPolicy).toEqual(job.capabilityPolicy);
  expect(execution.callbackClaim.usedAt).toBeNull();
  expect(
    execution.callbackClaim.expiresAt.getTime() -
      execution.bootstrapExpiresAt.getTime(),
  ).toBe((row.callbackMinutes - 5) * 60_000);
  expect(await f.owner(job.conversationKey)).toBe(execution.id);
  return { job, attempt, execution };
}

function codeResult(attemptId: string) {
  return {
    attemptId,
    result: {
      status: 'COMPLETED',
      safeSummary: 'Synthetic PR-only task completed.',
      retryable: false,
      artifacts: [],
      finishedAt: new Date().toISOString(),
    },
    events: [
      { type: 'started', attemptId },
      { type: 'completed', attemptId },
    ],
  };
}

function reportResult() {
  return {
    version: 'repository-analysis-result.v1',
    status: 'completed',
    safeSummary: '合成分析报告。',
    evidence: [
      { path: 'src/control.ts', startLine: 1, endLine: 2, reason: '调用位置' },
    ],
    inspectedScope: ['src/control.ts'],
    uncoveredReasons: ['仅静态分析'],
    repository: syntheticRepository(analysis).repository,
    fixedCommit,
    completedAt: new Date().toISOString(),
    usedBudget: {
      inputTokens: 0,
      outputTokens: 0,
      files: 1,
      sourceBytes: 100,
      toolCalls: 1,
    },
  };
}

const cases: {
  row: ExpectedExecution;
  source: string;
  unknownWrite?: boolean;
}[] = [
  { row: smoke, source: 'INTERNAL' },
  { row: qa, source: 'FEISHU' },
  { row: office, source: 'FEISHU' },
  { row: office, source: 'FEISHU', unknownWrite: true },
  { row: analysis, source: 'FEISHU' },
  { row: code, source: 'GITHUB' },
  { row: code, source: 'FEISHU' },
];
for (const { row, source, unknownWrite } of cases) {
  isolated(
    `P2-C07/D01/E/G real queues, production adapters and callback: ${source} ${row.id} ${unknownWrite ? 'UNKNOWN' : 'success'}`,
    async (f) => {
      const reference = crypto.randomUUID();
      if (row === office) expect(await prepareOfficeGrant(f)).toBe(true);
      const jobId = await f.submit(row, reference, source === 'FEISHU');
      const initial = await f.stored(jobId);
      expect(initial.invocation.source).toBe(source);
      expect(initial.status).toBe('QUEUED');
      expect(initial.attempts).toHaveLength(0);
      expect(
        await db.outboxEvent.findMany({
          where: { jobId },
          select: { kind: true, queueSequence: true },
        }),
      ).toEqual([{ kind: 'JOB_ENQUEUE', queueSequence: 0 }]);
      if (row === office) {
        const message = await f.message(reference);
        expect(message.contextSource).toMatch(/^[a-f0-9]{64}$/);
        expect(message.contextSource).not.toBe(row.policyHash);
      }
      expect(f.replies).toHaveLength(0);
      const { jobs, controls } = f.startQueues();
      await eventually(
        async () => (await jobs.getJob(`${jobId}-0`))?.isCompleted() ?? false,
      );
      expect((await jobs.getJob(`${jobId}-0`))?.data).toEqual({ jobId });
      const { attempt, execution } = await claimed(f, jobId, row);
      expect(execution.externalRunId).toBeNull();
      expect(f.permission.reads).toBe(
        row === code ? (source === 'GITHUB' ? 2 : 1) : 0,
      );
      for (const trace of f.actions.traces) {
        expect(trace.calls.start).toBe(Number(trace.row === row));
        expect(trace.calls.valid).toBe(true);
      }
      const gateway = runnerGateway(f, execution.id, unknownWrite);
      // P2-E02. A valid identity for any other workflow must leave this claim intact.
      for (const wrong of executionMatrix) {
        if (wrong === row) continue;
        expect((await gateway.bootstrap(wrong)).status).toBe(
          row === analysis ? 403 : wrong === analysis ? 401 : 404,
        );
      }
      expect(
        (await f.stored(jobId)).attempts[0]?.execution?.externalRunId,
      ).toBeNull();
      const bootstrap = await gateway.bootstrap();
      expect(bootstrap.status).toBe(200);
      const payload = (await bootstrap.json()) as {
        attemptId: string;
        smokeReference?: string;
        instruction?: string;
        request?: { commit: string };
      };
      expect(payload.attemptId).toBe(attempt.id);
      if (row === smoke) expect(payload.smokeReference).toBe(reference);
      if (row === qa) expect(payload.instruction === question).toBe(true);
      if (row.callbackMinutes === 17)
        expect((await gateway.bootstrap()).status).toBe(404);
      if (row === analysis) {
        expect(payload.request?.commit).toBe(fixedCommit);
        expect((await gateway.request('start')).status).toBe(200);
        const view = {
          files: [{ path: 'src/control.ts', lines: 5 }],
          sourceBytes: 100,
          toolCalls: 1,
          softLimitReached: false,
          visitedPathHashes: ['b'.repeat(64)],
        };
        expect((await gateway.request('view', view)).status).toBe(202);
        expect((await gateway.request('view', view)).status).toBe(409);
      }
      const bound = (await f.stored(jobId)).attempts[0]?.execution;
      expect(bound?.externalRunId).toBe(BigInt(gateway.runId));
      expect(bound?.externalRunAttempt).toBe(1);
      const session = await gateway.session();
      expect((await session.crossProxy()).status).toBe(401);
      const model = await session.model();
      expect(model.status).toBe(200);
      const output = (await model.json()) as { output_text: string };
      expect(gateway.calls.model).toBe(1);
      expect(gateway.calls.safe).toBe(true);
      const attemptId = attempt.id;
      let result: unknown;
      if (row === office) {
        const receipt = await session.tool();
        expect(receipt.status).toBe(200);
        expect(((await receipt.json()) as { ok: boolean }).ok).toBe(
          !unknownWrite,
        );
        expect((await session.tool()).status).toBe(409);
        expect(gateway.calls.writes).toBe(1);
        expect(gateway.calls.readbacks).toBe(unknownWrite ? 0 : 1);
        expect(gateway.calls.userChecks).toBeGreaterThan(0);
        expect(gateway.calls.botChecks).toBeGreaterThan(0);
        expect(
          await db.larkToolOperation.findMany({
            where: { invocationId: initial.invocationId },
            select: { state: true },
          }),
        ).toEqual([{ state: unknownWrite ? 'UNKNOWN' : 'SUCCEEDED' }]);
        result = { attemptId, result: { status: 'COMPLETED' } };
      } else if (row === analysis) {
        const report = reportResult();
        expect(
          (
            await gateway.request('callback', {
              ...report,
              fixedCommit: 'b'.repeat(40),
            })
          ).status,
        ).toBe(409);
        expect(
          (
            await gateway.request('callback', {
              ...report,
              evidence: [{ ...report.evidence[0], endLine: 6 }],
            })
          ).status,
        ).toBe(409);
        result = report;
      } else if (row === code) {
        expect(initial.capabilityPolicy).toMatchObject({
          writePolicy: 'pull-request-only',
        });
        result = codeResult(attemptId);
      } else {
        expect((await session.tool()).status).toBe(403);
        expect(gateway.calls.writes).toBe(0);
        expect(
          (await gateway.request('callback', codeResult(attemptId))).status,
        ).toBe(400);
        if (row === smoke) {
          expect(output.output_text === `42 | ${reference}`).toBe(true);
          for (const answerText of [
            '42',
            '42 | another-reference',
            `41 | ${reference}`,
          ]) {
            expect(
              (
                await gateway.request('callback', {
                  attemptId,
                  result: { status: 'COMPLETED', answerText },
                })
              ).status,
            ).toBe(409);
          }
        } else expect(output.output_text === answer).toBe(true);
        result = {
          attemptId,
          result: { status: 'COMPLETED', answerText: output.output_text },
        };
      }
      for (const wrong of executionMatrix) {
        if (wrong === row) continue;
        expect([400, 401, 403, 404, 409]).toContain(
          (await gateway.request('callback', result, wrong)).status,
        );
      }
      expect(
        (await f.stored(jobId)).attempts[0]?.execution?.callbackClaim?.usedAt,
      ).toBeNull();
      if (row === smoke) {
        const accepted = await Promise.all([
          gateway.request('callback', result),
          gateway.request('callback', result),
        ]);
        expect(accepted.map(({ status }) => status).sort()).toEqual([202, 409]);
      } else
        expect((await gateway.request('callback', result)).status).toBe(202);
      expect((await gateway.request('callback', result)).status).toBe(
        row === code ? 404 : 409,
      );
      const saved = await f.stored(jobId);
      const terminal = unknownWrite ? 'FAILED' : 'COMPLETED';
      expect([
        saved.status,
        saved.attempts[0]?.status,
        saved.attempts[0]?.execution?.status,
      ]).toEqual([terminal, terminal, terminal]);
      expect(Boolean(saved.attempts[0]?.execution?.callbackClaim?.usedAt)).toBe(
        true,
      );
      expect(saved.attempts).toHaveLength(1);
      if (row === analysis) {
        const record = await db.repositoryAnalysis.findUniqueOrThrow({
          where: { jobId },
        });
        expect(record.resultStatus).toBe('completed');
        if (!record.reportEncrypted)
          throw new Error('Missing protected report');
        const report = JSON.parse(
          f.cipher.decrypt(
            record.reportEncrypted,
            analysisAAD(record, 'report'),
          ),
        );
        expect(report.usedBudget).toMatchObject({
          inputTokens: 17,
          outputTokens: 5,
          files: 1,
        });
        expect(report.fixedCommit).toBe(fixedCommit);
      }
      if (row === qa || row === office) {
        expect(f.replies).toHaveLength(0);
        await f.poll();
        await f.poll();
        expect(f.receipts.reactions).toEqual([reference]);
        expect(f.receipts.cards).toEqual([reference]);
        expect(f.receipts.updates.every((id) => id === 'fixture-card')).toBe(
          true,
        );
        expect(f.receipts.scoped).toBe(true);
        expect(f.replies).toEqual([
          { messageId: reference, scoped: true, exactAnswer: row === qa },
        ]);
        expect((await f.message(reference)).finalReply).toBe('SENT');
      } else if (row === smoke) {
        expect(f.replies).toHaveLength(0);
        expect(f.receipts.reactions).toHaveLength(0);
        expect(f.receipts.cards).toHaveLength(0);
      }
      const release = await db.outboxEvent.findFirstOrThrow({
        where: {
          jobId,
          kind: 'EXECUTION_CONVERSATION_RELEASE',
          queueSequence: 1,
        },
        select: { id: true },
      });
      const controlId = `execution-control-${release.id}`;
      await eventually(
        async () => (await controls.getJob(controlId))?.isCompleted() ?? false,
      );
      expect((await controls.getJob(controlId))?.data).toEqual({
        outboxEventId: release.id,
      });
      expect(await f.owner(saved.conversationKey)).toBeNull();
      expect((await f.dispatch(jobId)).status).toBe('skipped');
      expect(f.actions.runs.size).toBe(1);
      expect(
        f.actions.traces.every(
          ({ calls }) => calls.valid && calls.cancelRun === 0,
        ),
      ).toBe(true);
    },
  );
}

isolated(
  'P2-B01/B02/B06 repeated admissions keep first route and initial outbox',
  async (f) => {
    const workspaceId = f.scope.workspaceId;
    const reference = crypto.randomUUID();
    const admissions = await Promise.all(
      [0, 1].map(() => enqueueCodexSmoke(f.prisma, workspaceId, reference)),
    );
    expect(new Set(admissions.map((item) => item.job.id)).size).toBe(1);
    expect(admissions.filter((item) => item.created)).toHaveLength(1);
    const id = crypto.randomUUID();
    await Promise.all([f.receive(id), f.receive(id)]);
    const first = await f.message(id);
    expect(first.kind).toBe('CODEX_FEISHU_QA');
    expect(Boolean(first.invocation.job)).toBe(true);
    const { appId, tenantKey } = f.scope;
    const original = await db.invocation.findUniqueOrThrow({
      where: { id: first.invocationId, workspaceId },
      select: { conversationKey: true, sourceEventId: true },
    });
    for (const [senderOpenId, chatId] of [
      ['ou_AnotherMember', f.chatId],
      [f.senderOpenId, 'oc_AnotherGroup'],
    ] as const) {
      await expect(
        createOrGetLarkMessage(f.prisma, {
          authorized: {
            ...original,
            source: 'feishu',
            workspaceId,
            actorId: f.actorId,
            memberRole: 'OPERATOR',
            anchor: 'message',
            instruction: question,
            receivedAt: new Date().toISOString(),
          },
          anchor: { appId, tenantKey, chatId, messageId: id },
          senderOpenId,
          chatType: 'group',
        }),
      ).rejects.toThrow('Lark message identity conflict');
    }
    expect(await f.message(id)).toEqual(first);
    await f.receive(id, question, false);
    expect(await f.message(id)).toEqual(first);
    const oldId = crypto.randomUUID();
    await f.receive(oldId, question, false);
    await f.receive(oldId);
    const old = await f.message(oldId);
    expect(old.kind).toBe('CHAT');
    expect(old.invocation.job).toBeNull();
    expect(await db.invocation.count({ where: { workspaceId } })).toBe(3);
    expect(await db.job.count({ where: { invocation: { workspaceId } } })).toBe(
      2,
    );
    expect(
      await db.outboxEvent.count({
        where: {
          job: { invocation: { workspaceId } },
          kind: 'JOB_ENQUEUE',
          queueSequence: 0,
        },
      }),
    ).toBe(2);
    expect(f.replies).toHaveLength(0);
  },
);

isolated(
  'P2-B07 failed initial outbox rolls back message and Job, no legacy route or generic admission',
  async (f) => {
    const { workspaceId } = f.scope;
    let interrupted = 0;
    const failing = db.$extends({
      query: {
        outboxEvent: {
          async create() {
            interrupted++;
            throw new Error('Synthetic initial outbox interruption');
          },
        },
      },
    }) as unknown as PrismaClient;
    const id = crypto.randomUUID();
    await f.receive(id, question, true, failing);
    expect(interrupted).toBe(1);
    expect(await db.invocation.count({ where: { workspaceId } })).toBe(0);
    expect(
      await db.larkMessage.count({ where: { appId: f.scope.appId } }),
    ).toBe(0);
    expect(await db.job.count({ where: { invocation: { workspaceId } } })).toBe(
      0,
    );
    expect(f.replies).toHaveLength(0);
    for (const row of [qa, office]) {
      await expect(
        createOrGetInvocationJob(f.prisma, {
          workspaceId,
          actorId: f.actorId,
          source: 'feishu',
          anchor: 'message',
          conversationKey: id,
          idempotencyKey: id,
          sourceEventId: id,
          instruction: question,
          receivedAt: new Date(),
          repositoryId: syntheticRepository(row).repositoryId,
          capabilitySnapshot: createAdmittedSnapshot(row.id, 'feishu'),
        }),
      ).rejects.toThrow('Feishu Codex requires an admitted Lark message');
    }
    await f.receive(id);
    expect((await f.message(id)).kind).toBe('CODEX_FEISHU_QA');
    expect(
      await db.outboxEvent.count({
        where: { job: { invocation: { workspaceId } } },
      }),
    ).toBe(1);
  },
);

async function rejected(f: ExecutionFixture, jobId: string) {
  expect((await f.dispatch(jobId)).status).toBe('rejected');
  const saved = await f.stored(jobId);
  expect(saved.status).toBe('FAILED');
  expect(saved.currentAttemptNumber).toBe(0);
  expect(saved.attempts).toHaveLength(0);
  expect(await f.owner(saved.conversationKey)).toBeNull();
  expect(
    await db.auditEvent.count({
      where: { jobId, action: 'job_rejected_by_execution_policy' },
    }),
  ).toBe(1);
  expect(f.actions.runs.size).toBe(0);
}

for (const drift of [false, true]) {
  isolated(
    `P2-B08/G05 confirmed plan uses the code workflow only with the original scope: drift=${drift}`,
    async (f) => {
      const confirmation = await f.confirmPlan();
      const { jobId, plan } = confirmation;
      expect(confirmation.actorId).toBe(f.actorId);
      expect(confirmation.scopeHash === plan.scopeHash).toBe(true);
      expect(plan.baseSha).toBe(fixedCommit);
      expect(plan.repositoryId).toBe(syntheticRepository(code).repositoryId);
      expect(
        await db.outboxEvent.count({
          where: { jobId, kind: 'JOB_ENQUEUE', queueSequence: 0 },
        }),
      ).toBe(1);
      if (drift) {
        await db.planConfirmation.update({
          where: { jobId },
          data: { scopeHash: '0'.repeat(64) },
        });
        await rejected(f, jobId);
        expect(f.permission.reads).toBe(0);
        return;
      }
      expect((await f.dispatch(jobId)).status).toBe('dispatched');
      const { attempt, execution } = await claimed(f, jobId, code);
      const gateway = runnerGateway(f, execution.id);
      const bootstrap = await gateway.bootstrap();
      expect(bootstrap.status).toBe(200);
      const payload = (await bootstrap.json()) as {
        planBase?: { ref: string; sha: string };
        instruction: string;
      };
      expect(payload.planBase).toEqual({ ref: 'main', sha: fixedCommit });
      expect(
        payload.instruction.includes('去除重复请求') &&
          !payload.instruction.includes('/execute '),
      ).toBe(true);
      expect(
        (await gateway.request('callback', codeResult(attempt.id))).status,
      ).toBe(202);
      expect((await f.stored(jobId)).status).toBe('COMPLETED');
      expect(f.permission.reads).toBe(1);
      expect(
        f.actions.traces.every(
          ({ row, calls }) => calls.start === Number(row === code),
        ),
      ).toBe(true);
    },
  );
}

isolated(
  'P2-B08 signed PR comments require current repository write permission and preserve first admission',
  async (f) => {
    const event = crypto.randomUUID();
    f.permission.allowed = false;
    expect((await f.receiveGitHub(event)).status).toBe(403);
    expect(
      await db.invocation.count({
        where: { workspaceId: f.scope.workspaceId },
      }),
    ).toBe(0);
    f.permission.allowed = true;
    const first = await f.submit(code, event);
    expect(await f.submit(code, event)).toBe(first);
    expect(
      await db.outboxEvent.count({
        where: { jobId: first, kind: 'JOB_ENQUEUE' },
      }),
    ).toBe(1);
    expect(f.permission.reads).toBe(3);
    f.permission.allowed = false;
    await rejected(f, first);
    expect(f.permission.reads).toBe(4);
  },
);

for (const variant of ['parent', 'budget', 'repository', 'commit'] as const) {
  isolated(
    `P2-B09 invalid analysis admission creates no Job or enqueue: ${variant}`,
    async (f) => {
      const id = crypto.randomUUID();
      await f.receive(id, '/analyze 解释调用链');
      const { invocationId, kind } = await f.message(id);
      expect(kind).toBe('REPOSITORY_ANALYSIS');
      const { invocation } = await db.larkMessage.update({
        where: { invocationId },
        data: { processingState: 'CLAIMED' },
        select: { invocation: { select: { conversationKey: true } } },
      });
      const { workspaceId } = f.scope;
      if (variant === 'repository') {
        await db.workspaceRepository.updateMany({
          where: {
            workspaceId,
            providerRepositoryId: f.analysisConfig.repositoryId,
          },
          data: { enabled: false },
        });
      }
      let reads = 0;
      const budget = repositoryAnalysisBudgetDefaults.low;
      const admission = createLarkRepositoryAnalysis(
        f.prisma,
        {
          ...f.analysisConfig,
          async readBase() {
            reads++;
            const base = await f.analysisConfig.readBase();
            return variant === 'commit' ? { ...base, sha: '' } : base;
          },
        },
        {
          ...f.scope,
          actorId: f.actorId,
          senderOpenId: f.senderOpenId,
          conversationKey: invocation.conversationKey,
        },
        invocationId,
        '解释调用链',
        variant === 'budget'
          ? { ...budget, maxInputTokens: budget.maxInputTokens + 1 }
          : budget,
        variant === 'parent' ? `A_${'0'.repeat(32)}` : undefined,
      );
      if (variant === 'commit')
        await expect(admission).rejects.toMatchObject({ name: 'ZodError' });
      else expect(await admission).toBeNull();
      expect(reads).toBe(variant === 'commit' ? 1 : 0);
      expect(
        await db.repositoryAnalysis.count({ where: { workspaceId } }),
      ).toBe(0);
      expect(await db.job.count({ where: { invocationId } })).toBe(0);
      expect(
        await db.outboxEvent.count({
          where: { job: { invocation: { workspaceId } }, kind: 'JOB_ENQUEUE' },
        }),
      ).toBe(0);
      expect(f.actions.runs.size).toBe(0);
    },
  );
}

for (const variant of [
  'member',
  'group',
  'repository',
  'oauth',
  'permission',
  'office',
  'disabled',
  'analysis',
  'budget',
  'commit',
  'reference',
  'scope',
  'target',
] as const) {
  isolated(
    `P2-B09/C02/C03 revoked or missing dispatch scope: ${variant}`,
    async (f) => {
      const row =
        variant === 'oauth' || variant === 'target' || variant === 'permission'
          ? code
          : variant === 'office'
            ? office
            : variant === 'analysis' ||
                variant === 'budget' ||
                variant === 'commit'
              ? analysis
              : variant === 'scope' || variant === 'reference'
                ? smoke
                : qa;
      const jobId = await f.submit(
        row,
        crypto.randomUUID(),
        variant === 'oauth' || variant === 'permission',
      );
      const { invocationId } = await f.stored(jobId);
      const { workspaceId } = f.scope;
      switch (variant) {
        case 'member':
          await db.workspaceMember.update({
            where: { id: f.actorId },
            data: { active: false },
          });
          break;
        case 'group':
          f.deps.larkTrust.allowedGroupChatIds = [];
          break;
        case 'repository':
          await db.workspaceRepository.updateMany({
            where: {
              workspaceId,
              providerRepositoryId: syntheticRepository(row).repositoryId,
            },
            data: { enabled: false },
          });
          break;
        case 'oauth':
          await db.gitHubIdentityBinding.updateMany({
            where: { workspaceId, actorId: f.actorId },
            data: { invalidatedAt: new Date() },
          });
          break;
        case 'permission':
          f.permission.allowed = false;
          break;
        case 'office':
          await db.larkMessage.update({
            where: { invocationId },
            data: { contextSource: 'UNCLASSIFIED' },
          });
          break;
        case 'disabled':
          f.deps.feishuCodexEnabled = false;
          break;
        case 'analysis':
          f.deps.analysisEnabled = false;
          break;
        case 'budget':
          await db.repositoryAnalysis.update({
            where: { jobId },
            data: { budgetHash: '0'.repeat(64) },
          });
          break;
        case 'commit':
          await db.repositoryAnalysis.update({
            where: { jobId },
            data: { fixedCommit: 'b'.repeat(40) },
          });
          break;
        case 'reference':
          await db.invocation.update({
            where: { id: invocationId },
            data: { sourceEventId: crypto.randomUUID() },
          });
          break;
        case 'scope':
          f.deps.smokeWorkspaceId = '';
          break;
        case 'target':
          await db.invocation.update({
            where: { id: invocationId },
            data: { repositoryId: syntheticRepository(smoke).repositoryId },
          });
          break;
      }
      await rejected(f, jobId);
    },
  );
}

for (const row of executionMatrix) {
  isolated(`P2-B10 drift and v1 frozen owner: ${row.id}`, async (f) => {
    const wrongSource = await f.submit(row);
    await db.invocation.update({
      where: { id: (await f.stored(wrongSource)).invocationId },
      data: { source: row === code ? 'INTERNAL' : 'GITHUB' },
    });
    await rejected(f, wrongSource);
    for (const data of [
      { capabilityId: null },
      { capabilityId: 'unregistered' },
      { capabilityId: row === smoke ? qa.id : smoke.id },
      { capabilityPolicyHash: '0'.repeat(64) },
      {
        capabilityPolicy: {
          ...resolveExecutionCapability(row.id),
          workflow: 'deepauto-review.yml',
        },
      },
    ]) {
      const jobId = await f.submit(row);
      await db.job.update({ where: { id: jobId }, data });
      await rejected(f, jobId);
    }
    const previous = createExecutionCapabilitySnapshot({
      ...resolveExecutionCapability(row.id),
      owner: 'previous-owner',
    });
    const jobId = await f.submit(row);
    await db.job.update({
      where: { id: jobId },
      data: {
        capabilityPolicy: previous.policy,
        capabilityPolicyHash: previous.policyHash,
      },
    });
    if (row === code || row === smoke) {
      expect((await f.dispatch(jobId)).status).toBe('dispatched');
      const current = await f.stored(jobId);
      expect(current.attempts[0]?.execution?.capabilityPolicyHash).toBe(
        previous.policyHash,
      );
      expect(current.attempts[0]?.execution?.capabilityPolicy).toEqual(
        previous.policy,
      );
    } else await rejected(f, jobId);
    expect((await f.stored(jobId)).capabilityPolicyHash).toBe(
      previous.policyHash,
    );
  });
}

isolated(
  'P2-C01/C09 queue carries only a reference, never a second execution choice',
  async (f) => {
    const jobId = await f.submit(qa);
    let harness = 0;
    const deps = {
      ...f.deps,
      runHarness: async () => {
        harness++;
        throw new Error('No local fallback');
      },
    };
    const processJob = createGitHubActionsQueueProcessor(
      { workerId: crypto.randomUUID() },
      deps,
    );
    const deliver = (id?: string) =>
      processJob({
        data: {
          jobId: id,
          capabilityId: code.id,
          workflow: code.workflow,
          repositoryId: syntheticRepository(code).repositoryId,
        },
      } as never);
    expect((await deliver()).status).toBe('skipped');
    expect((await deliver(crypto.randomUUID())).status).toBe('skipped');
    const cancelled = await f.submit(smoke);
    await requestJobCancellation(db, {
      jobId: cancelled,
      requestedByActorId: f.actorId,
    });
    expect((await deliver(cancelled)).status).toBe('skipped');
    const controller = f.actions.adapter(qa.id).controller;
    const accepted = controller.dispatch;
    controller.dispatch = async (input) => {
      await accepted(input);
      throw new Error('Synthetic lost dispatch response');
    };
    expect((await deliver(jobId)).status).toBe('dispatched');
    expect((await deliver(jobId)).status).toBe('skipped');
    await claimed(f, jobId, qa);
    expect(f.actions.adapter(qa.id).calls.start).toBe(1);
    expect(f.actions.runs.size).toBe(1);
    expect(harness).toBe(0);
    expect(f.replies).toHaveLength(0);
  },
);

isolated(
  'P2-C04 same-thread FIFO and independent thread progress',
  async (f) => {
    const root = crypto.randomUUID();
    const first = await f.submit(qa, root);
    const next = crypto.randomUUID();
    await f.receive(next, question, true, f.prisma, root);
    const second = (await f.message(next)).invocation.job?.id;
    if (!second) throw new Error('Missing same-thread Job');
    const independent = await f.submit(qa);
    expect((await f.stored(first)).conversationKey).toBe(
      (await f.stored(second)).conversationKey,
    );
    expect((await f.dispatch(second)).status).toBe('deferred');
    const active = await f.dispatch(first);
    if (!active.executionId || !active.attemptId)
      throw new Error('Missing first dispatch');
    expect((await f.dispatch(second)).status).toBe('deferred');
    expect((await f.stored(second)).attempts).toHaveLength(0);
    expect((await f.dispatch(independent)).status).toBe('dispatched');
    const gateway = runnerGateway(f, active.executionId);
    expect((await gateway.bootstrap()).status).toBe(200);
    expect(
      (
        await gateway.request('callback', {
          attemptId: active.attemptId,
          result: { status: 'COMPLETED', answerText: answer },
        })
      ).status,
    ).toBe(202);
    const release = await db.outboxEvent.findFirstOrThrow({
      where: { jobId: first, kind: 'EXECUTION_CONVERSATION_RELEASE' },
    });
    await processExecutionControl({ outboxEventId: release.id }, f.deps);
    expect((await f.dispatch(second)).status).toBe('dispatched');
    const successor = await claimed(f, second, qa);
    await processExecutionControl({ outboxEventId: release.id }, f.deps);
    expect(await f.owner(successor.job.conversationKey)).toBe(
      successor.execution.id,
    );
    expect(f.actions.runs.size).toBe(3);
  },
);

isolated(
  'P2-C05 both consumers read QUEUED before competing, only one owns the claim',
  async (f) => {
    const jobId = await f.submit(smoke);
    let reads = 0;
    let open!: () => void;
    const barrier = new Promise<void>((resolve) => {
      open = resolve;
    });
    const consume = () => {
      const prisma = db.$extends({
        query: {
          job: {
            async findUnique({ args, query }) {
              const result = await query(args);
              if (args.where.id === jobId && reads < 2) {
                reads++;
                if (reads === 2) open();
                await barrier;
              }
              return result;
            },
          },
        },
      }) as unknown as PrismaClient;
      return executeQueuedGitHubActionsJob(
        { jobId, workerId: crypto.randomUUID() },
        { ...f.deps, prisma },
      );
    };
    const states = (await Promise.all([consume(), consume()])).map(
      (result) => result.status,
    );
    expect(reads).toBe(2);
    expect(states.filter((state) => state === 'dispatched')).toHaveLength(1);
    expect(states).toContain('deferred');
    expect((await f.dispatch(jobId)).status).toBe('skipped');
    const winner = await claimed(f, jobId, smoke);
    expect(
      await db.executionCallbackClaim.count({
        where: { executionId: winner.execution.id },
      }),
    ).toBe(1);
    expect(f.actions.runs.size).toBe(1);
  },
);

for (const variant of [
  'cancel',
  'policy',
  'source',
  'authority',
  'database',
  'after-create',
] as const) {
  isolated(`P2-C06 preflight to transaction race: ${variant}`, async (f) => {
    const storageFailure = variant === 'database' || variant === 'after-create';
    const jobId = await f.submit(smoke);
    const original = await f.stored(jobId);
    let interceptions = 0;
    // Use an independent committed write before the worker's first conditional
    // UPDATE. The claimed row must still agree with the preflight projection.
    const prisma = db.$extends({
      query: {
        job: {
          async updateMany({ args, query }) {
            if (args.where?.id === jobId && args.data.status === 'RUNNING') {
              interceptions++;
              if (variant === 'cancel') {
                await requestJobCancellation(db, {
                  jobId,
                  requestedByActorId: f.actorId,
                });
              } else if (variant === 'policy') {
                const previous = createExecutionCapabilitySnapshot({
                  ...resolveExecutionCapability(smoke.id),
                  owner: 'previous',
                });
                await db.job.update({
                  where: { id: jobId },
                  data: {
                    capabilityPolicy: previous.policy,
                    capabilityPolicyHash: previous.policyHash,
                  },
                });
              } else if (variant === 'source') {
                await db.invocation.update({
                  where: { id: original.invocationId },
                  data: { source: 'GITHUB' },
                });
              } else if (variant === 'authority') {
                await db.workspaceRepository.updateMany({
                  where: { workspaceId: f.scope.workspaceId },
                  data: { enabled: false },
                });
              }
            }
            return query(args);
          },
        },
        execution: {
          async create({ args, query }) {
            if (variant === 'database')
              throw new Error('Synthetic execution storage outage');
            const created = await query(args);
            if (variant === 'after-create')
              throw new Error('Synthetic execution storage outage');
            return created;
          },
        },
      },
    }) as unknown as PrismaClient;
    const consume = executeQueuedGitHubActionsJob(
      { jobId, workerId: crypto.randomUUID() },
      { ...f.deps, prisma },
    );
    if (storageFailure)
      await expect(consume).rejects.toThrow(
        'Synthetic execution storage outage',
      );
    else
      expect((await consume).status).toBe(
        variant === 'cancel' ? 'skipped' : 'rejected',
      );
    expect(interceptions).toBe(1);
    const saved = await f.stored(jobId);
    expect(saved.status).toBe(
      storageFailure ? 'QUEUED' : variant === 'cancel' ? 'CANCELLED' : 'FAILED',
    );
    expect(saved.currentAttemptNumber).toBe(0);
    expect(saved.attempts).toHaveLength(0);
    expect(
      await db.auditEvent.count({
        where: { jobId, action: 'job_rejected_by_execution_policy' },
      }),
    ).toBe(storageFailure || variant === 'cancel' ? 0 : 1);
    expect(
      await db.executionCallbackClaim.count({
        where: { execution: { attempt: { jobId } } },
      }),
    ).toBe(0);
    expect(f.actions.runs.size).toBe(0);
    expect(await f.owner(saved.conversationKey)).toBeNull();
  });
}

isolated(
  'P2-C07 equal policy hashes do not authorize swapping preflight between jobs',
  async (f) => {
    const first = await f.submit(smoke);
    const second = await f.submit(smoke);
    const expectedJob = await getQueuedExecutionJob(f.prisma, first);
    if (!expectedJob) throw new Error('Missing preflight');
    const plan = resolveQueuedExecution(
      expectedJob,
      expectedJob.invocation.source,
    );
    const authority = await getQueuedExecutionAuthority(f.prisma, expectedJob);
    if (!plan.ok || !authority) throw new Error('Invalid preflight');
    await expect(
      startQueuedJobExecution(f.prisma, second, {
        expectedJob,
        authority,
        capabilitySnapshot: plan.snapshot,
        bootstrapCapabilityHash: createExecutionBootstrapCapability().hash,
        bootstrapExpiresAt: new Date(Date.now() + 300_000),
        callbackExpiresAt: new Date(Date.now() + 1_020_000),
      }),
    ).rejects.toThrow('QUEUED_EXECUTION_BINDING_CHANGED');
    for (const jobId of [first, second]) {
      const job = await f.stored(jobId);
      expect(job.status).toBe('QUEUED');
      expect(job.currentAttemptNumber).toBe(0);
      expect(job.attempts).toHaveLength(0);
    }
    expect(f.actions.runs.size).toBe(0);
  },
);

isolated(
  'P2-C08 losing the temporary claim before handoff cannot start or unlock a successor',
  async (f) => {
    const jobId = await f.submit(qa);
    const { conversationKey } = await f.stored(jobId);
    const successor = crypto.randomUUID();
    const prisma = db.$extends({
      query: {
        execution: {
          async create({ args, query }) {
            const result = await query(args);
            await redis.set(
              `deepauto:conversation:${conversationKey}`,
              successor,
              'PX',
              30_000,
              'XX',
            );
            return result;
          },
        },
      },
    }) as unknown as PrismaClient;
    try {
      const result = await executeQueuedGitHubActionsJob(
        { jobId, workerId: crypto.randomUUID() },
        { ...f.deps, prisma },
      );
      expect(result.status).toBe('failed');
      const job = await f.stored(jobId);
      expect([
        job.status,
        job.attempts[0]?.status,
        job.attempts[0]?.execution?.status,
      ]).toEqual(['FAILED', 'FAILED', 'FAILED']);
      expect(f.actions.runs.size).toBe(0);
      expect(await f.owner(conversationKey)).toBe(successor);
      expect(
        await db.outboxEvent.count({ where: { jobId, kind: 'JOB_ENQUEUE' } }),
      ).toBe(1);
    } finally {
      await releaseConversationClaim(redis, conversationKey, successor);
    }
  },
);

async function running(f: ExecutionFixture, row: ExpectedExecution) {
  const jobId = await f.submit(row);
  const dispatch = await f.dispatch(jobId);
  if (!dispatch.executionId || !dispatch.attemptId)
    throw new Error('Missing dispatch');
  const gateway = runnerGateway(f, dispatch.executionId);
  expect((await gateway.bootstrap()).status).toBe(200);
  return {
    jobId,
    executionId: dispatch.executionId,
    attemptId: dispatch.attemptId,
    gateway,
    run: f.actions.runFor(dispatch.executionId).run,
  };
}
async function cancel(f: ExecutionFixture, jobId: string) {
  await requestJobCancellation(f.prisma, {
    jobId,
    requestedByActorId: f.actorId,
  });
  const event = await db.outboxEvent.findFirstOrThrow({
    where: { jobId, kind: 'EXECUTION_CANCEL' },
  });
  return { outboxEventId: event.id };
}

for (const row of executionMatrix) {
  isolated(
    `P2-F01/F02 same factory for recovery, control and terminal replay: ${row.id}`,
    async (f) => {
      // One active analysis per actor. Close each distinct sample through its
      // real expiry or reconciliation path before admitting the next one.
      const trace = f.actions.adapter(row.id).calls;
      const unbound = await f.submit(row);
      expect((await f.dispatch(unbound)).status).toBe('dispatched');
      const unboundControl = await cancel(f, unbound);
      expect(
        (await processExecutionControl(unboundControl, f.deps)).status,
      ).toBe('skipped');
      expect(trace.lookup).toBe(0);
      expect(trace.cancelRun).toBe(0);
      const pending = await claimed(f, unbound, row);
      await reconcileExpiredExecutionBootstraps(
        f.prisma,
        new Date(Date.now() + 301_000),
      );
      expect((await f.stored(unbound)).status).toBe('FAILED');
      const intent = await db.executionCancellationRequest.findUniqueOrThrow({
        where: { executionId: pending.execution.id },
      });
      expect(intent.attemptCount).toBe(0);

      const expired = await running(f, row);
      expired.run.cancelled = true;
      await db.executionCallbackClaim.update({
        where: { executionId: expired.executionId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const recovery = {
        ...f.deps,
        feishuCodexEnabled: false,
        analysisEnabled: false,
        smokeWorkspaceId: '',
      };
      const initial = trace.lookup;
      const reconciler = startGitHubActionsExecutionReconciler(
        recovery,
        60_000,
      );
      try {
        await eventually(
          async () => (await f.stored(expired.jobId)).status === 'CANCELLED',
        );
        expect(trace.lookup).toBeGreaterThan(initial);
      } finally {
        reconciler.stop();
      }
      const active = await running(f, row);
      f.deps.feishuCodexEnabled = false;
      f.deps.analysisEnabled = false;
      f.deps.smokeWorkspaceId = '';
      const control = await cancel(f, active.jobId);
      const repeat = await cancel(f, active.jobId);
      expect(repeat).toEqual(control);
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'retry',
      );
      const request = await db.executionCancellationRequest.findUniqueOrThrow({
        where: { executionId: active.executionId },
      });
      expect(request.status).toBe(
        row.callbackMinutes === 17 ? 'REQUESTED' : 'DISPATCHED',
      );
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'retry',
      );
      expect(trace.cancelRun).toBe(row.callbackMinutes === 17 ? 0 : 1);
      active.run.cancelled = true;
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'completed',
      );
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'skipped',
      );
      expect((await f.stored(active.jobId)).status).toBe('CANCELLED');
      expect((await f.stored(active.jobId)).attempts).toHaveLength(1);
      expect(trace.cancelRun).toBe(row.callbackMinutes === 17 ? 0 : 1);
      expect(trace.start).toBe(3);
      for (const entry of f.actions.traces) {
        expect(entry.calls.valid).toBe(true);
        if (entry.row !== row)
          expect(entry.calls).toEqual({
            start: 0,
            lookup: 0,
            cancelRun: 0,
            valid: true,
          });
      }
    },
  );
}

isolated(
  'P2-E03/E06/F07 concurrent single-use bootstrap and callback compete with cancellation',
  async (f) => {
    const jobId = await f.submit(qa);
    const dispatch = await f.dispatch(jobId);
    if (!dispatch.executionId || !dispatch.attemptId)
      throw new Error('Missing dispatch');
    const gateway = runnerGateway(f, dispatch.executionId);
    expect((await gateway.request('codex/session')).status).toBe(404);
    const claims = await Promise.all([
      gateway.bootstrap(),
      gateway.bootstrap(),
    ]);
    expect(claims.map((reply) => reply.status).sort()).toEqual([200, 404]);
    const body = {
      attemptId: dispatch.attemptId,
      result: { status: 'COMPLETED', answerText: answer },
    };
    expect(
      (
        await gateway.request('callback', {
          ...body,
          attemptId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(409);
    const callbacks = await Promise.all([
      gateway.request('callback', body),
      gateway.request('callback', body),
    ]);
    expect(callbacks.map((reply) => reply.status).sort()).toEqual([202, 409]);
    expect(
      (
        await requestJobCancellation(db, {
          jobId,
          requestedByActorId: f.actorId,
        })
      ).accepted,
    ).toBe(false);
    expect((await gateway.request('codex/session')).status).toBe(404);
    expect(
      await db.outboxEvent.count({
        where: { jobId, kind: 'EXECUTION_CONVERSATION_RELEASE' },
      }),
    ).toBe(1);
    const another = await running(f, qa);
    const intent = await cancel(f, another.jobId);
    expect(
      (
        await another.gateway.request('callback', {
          ...body,
          attemptId: another.attemptId,
        })
      ).status,
    ).toBe(409);
    expect((await another.gateway.request('codex/session')).status).toBe(404);
    expect((await f.stored(another.jobId)).status).toBe('RUNNING');
    another.run.cancelled = true;
    expect((await processExecutionControl(intent, f.deps)).status).toBe(
      'completed',
    );
    expect((await f.stored(another.jobId)).status).toBe('CANCELLED');
  },
);

for (const row of executionMatrix) {
  isolated(
    `P2-D07 explicit rejection and unknown dispatch outcomes: ${row.id}`,
    async (f) => {
      const { controller } = f.actions.adapter(row.id);
      let starts = 0;
      const codes =
        row === qa || row === office
          ? [400, 401, 403, 404, 422, 503, 0]
          : [403, 0];
      for (const status of codes) {
        const jobId = await f.submit(row);
        controller.dispatch = async () => {
          starts++;
          if (!status) throw new Error('Synthetic response lost');
          throw new GitHubRequestError(
            'dispatch',
            status,
            'synthetic-provider-sentinel',
          );
        };
        const attempt = await f.dispatch(jobId);
        const failed =
          row === code ||
          ((row === qa || row === office) &&
            [400, 401, 403, 404, 422].includes(status));
        expect(attempt.status).toBe(failed ? 'failed' : 'dispatched');
        const job = await f.stored(jobId);
        expect(job.attempts).toHaveLength(1);
        expect(job.status).toBe(failed ? 'FAILED' : 'RUNNING');
        const execution = await db.execution.findUniqueOrThrow({
          where: { id: attempt.executionId },
          select: { reason: true, retryable: true },
        });
        expect(
          execution.reason?.includes('synthetic-provider-sentinel') ?? false,
        ).toBe(false);
        expect(execution.retryable).toBe(false);
        expect((await f.dispatch(jobId)).status).toBe('skipped');
        expect(
          await db.outboxEvent.count({ where: { jobId, kind: 'JOB_ENQUEUE' } }),
        ).toBe(1);
        if (!failed)
          await reconcileExpiredExecutionBootstraps(
            f.prisma,
            new Date(Date.now() + 301_000),
          );
      }
      expect(starts).toBe(codes.length);
    },
  );
}

isolated(
  'P2-D07 the code adapter only enqueues two retries for a classified provider failure',
  async (f) => {
    const jobId = await f.submit(code);
    const { controller } = f.actions.adapter(code.id);
    let starts = 0;
    controller.dispatch = async () => {
      starts++;
      throw new GitHubRequestError(
        'dispatch',
        503,
        'synthetic-provider-sentinel',
      );
    };
    for (const status of [
      'retry_scheduled',
      'retry_scheduled',
      'failed',
      'skipped',
    ]) {
      expect((await f.dispatch(jobId)).status).toBe(status);
    }
    expect(starts).toBe(3);
    const saved = await f.stored(jobId);
    expect(saved.status).toBe('FAILED');
    expect(saved.currentAttemptNumber).toBe(3);
    expect(saved.attempts).toHaveLength(3);
    for (const attempt of saved.attempts) {
      expect(attempt.status).toBe('FAILED');
      expect(attempt.execution?.status).toBe('FAILED');
      expect(Boolean(attempt.execution?.callbackClaim?.usedAt)).toBe(true);
    }
    expect(
      await db.outboxEvent.findMany({
        where: { jobId, kind: 'JOB_ENQUEUE' },
        orderBy: { queueSequence: 'asc' },
        select: { queueSequence: true },
      }),
    ).toEqual([
      { queueSequence: 0 },
      { queueSequence: 2 },
      { queueSequence: 3 },
    ]);
    expect(await f.owner(saved.conversationKey)).toBeNull();
  },
);

for (const row of [smoke, qa, office]) {
  isolated(
    `P2-F03 bootstrap deadline B is independent of the callback window: ${row.id}`,
    async (f) => {
      const claimedJobId = await f.submit(row);
      await f.dispatch(claimedJobId);
      const { execution: active } = await claimed(f, claimedJobId, row);
      const { runId, capability } = f.actions.runFor(active.id);
      const proof = capability();
      if (!proof || !active.bootstrapExpiresAt)
        throw new Error('Missing test claim');
      const scope =
        row === smoke
          ? { smokeWorkspaceId: f.scope.workspaceId }
          : {
              feishu:
                row === qa
                  ? f.scope
                  : {
                      ...f.scope,
                      office: { memberId: f.actorId, groupChatId: f.chatId },
                    },
            };
      expect(
        await consumeExecutionBootstrapCapability(
          f.prisma,
          active.id,
          proof,
          BigInt(runId),
          1,
          new Date(active.bootstrapExpiresAt.getTime() - 1),
          scope,
        ),
      ).toBe(true);
      const jobId = await f.submit(row);
      await f.dispatch(jobId);
      const { execution } = await claimed(f, jobId, row);
      if (!execution.bootstrapExpiresAt) throw new Error('Missing expiry');
      const b = execution.bootstrapExpiresAt;
      expect(
        await reconcileExpiredExecutionBootstraps(
          f.prisma,
          new Date(b.getTime() - 1),
        ),
      ).toEqual([]);
      expect(await reconcileExpiredExecutionBootstraps(f.prisma, b)).toEqual([
        execution.id,
      ]);
      const saved = await f.stored(jobId);
      expect([
        saved.status,
        saved.attempts[0]?.status,
        saved.attempts[0]?.execution?.status,
      ]).toEqual(['FAILED', 'FAILED', 'TIMED_OUT']);
      expect((await f.stored(claimedJobId)).status).toBe('RUNNING');
      expect(Boolean(saved.attempts[0]?.execution?.callbackClaim?.usedAt)).toBe(
        true,
      );
      expect(
        await db.outboxEvent.count({
          where: { jobId, kind: 'EXECUTION_CONVERSATION_RELEASE' },
        }),
      ).toBe(1);
      expect((await f.dispatch(jobId)).status).toBe('skipped');
      expect(f.actions.runs.size).toBe(2);
    },
  );
}

isolated(
  'P2-F06 historical null requires matching code ownership, unrelated snapshots cannot control another Run',
  async (f) => {
    const empty = {
      capabilityId: null,
      capabilityPolicyHash: null,
      capabilityPolicy: Prisma.DbNull,
    };
    for (const row of executionMatrix) {
      const current = await running(f, row);
      await db.execution.update({
        where: { id: current.executionId },
        data: empty,
      });
      const before = f.actions.adapter(row.id).calls.lookup;
      const control = await cancel(f, current.jobId);
      const result = await processExecutionControl(control, f.deps);
      if (row === code) {
        expect(result.status).toBe('retry');
        expect(f.actions.adapter(code.id).calls.cancelRun).toBe(1);
      } else {
        expect(['failed', 'skipped']).toContain(result.status);
        expect(f.actions.adapter(row.id).calls.lookup).toBe(before);
      }
    }
    for (const mutation of [
      { capabilityId: 'unknown' },
      { capabilityPolicyHash: '0'.repeat(64) },
    ]) {
      const current = await running(f, code);
      await db.execution.update({
        where: { id: current.executionId },
        data: mutation,
      });
      const before = f.actions.adapter(code.id).calls.lookup;
      expect(
        (await processExecutionControl(await cancel(f, current.jobId), f.deps))
          .status,
      ).toBe('failed');
      expect(f.actions.adapter(code.id).calls.lookup).toBe(before);
    }
    expect(f.actions.adapter(code.id).calls.cancelRun).toBe(1);
    expect(f.actions.traces.every(({ calls }) => calls.valid)).toBe(true);
  },
);

isolated(
  'P2-F07 cancellation committed during a retryable failure suppresses the retry outbox',
  async (f) => {
    const current = await running(f, code);
    let cancelled = false;
    const prisma = db.$extends({
      query: {
        jobAttempt: {
          async findUniqueOrThrow({ args, query }) {
            const result = await query(args);
            if (args.where.id === current.attemptId && !cancelled) {
              cancelled = (
                await requestJobCancellation(db, {
                  jobId: current.jobId,
                  requestedByActorId: f.actorId,
                })
              ).accepted;
            }
            return result;
          },
        },
      },
    }) as unknown as PrismaClient;
    const result = await acceptExecutionCallbackByExecutionId(
      prisma,
      {
        executionId: current.executionId,
        attemptId: current.attemptId,
        result: {
          status: 'FAILED',
          failureCategory: 'INFRASTRUCTURE_FAILED',
          safeSummary: 'Synthetic infrastructure failure.',
          retryable: true,
          artifacts: [],
          finishedAt: new Date().toISOString(),
        },
        events: [],
      },
      {
        externalRunId: BigInt(current.gateway.runId),
        externalRunAttempt: 1,
        codeRepositoryId: syntheticRepository(code).repositoryId,
      },
    );
    expect(cancelled).toBe(true);
    expect(result).toEqual({ accepted: true });
    const job = await f.stored(current.jobId);
    expect(job.status).toBe('FAILED');
    expect(job.attempts).toHaveLength(1);
    expect(
      await db.outboxEvent.count({
        where: { jobId: current.jobId, kind: 'JOB_ENQUEUE' },
      }),
    ).toBe(1);
    expect((await f.dispatch(current.jobId)).status).toBe('skipped');
    expect(f.actions.adapter(code.id).calls.start).toBe(1);
  },
);

for (const settleAt of [1, 2]) {
  isolated(
    `P2-F07 settle during provider read ${settleAt} before cancellation`,
    async (f) => {
      const current = await running(f, code);
      const control = await cancel(f, current.jobId);
      const { controller, calls } = f.actions.adapter(code.id);
      const read = controller.getRun;
      let receipt = 0;
      controller.getRun = async (input) => {
        const result = await read(input);
        // Code allows the original result to supersede a pending cancellation.
        if (calls.lookup === settleAt)
          receipt = (
            await current.gateway.request(
              'callback',
              codeResult(current.attemptId),
            )
          ).status;
        return result;
      };
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'skipped',
      );
      expect(receipt).toBe(202);
      expect((await f.stored(current.jobId)).status).toBe('COMPLETED');
      expect(calls.cancelRun).toBe(0);
    },
  );
}

isolated(
  'P2-F02/F07 concurrent controls share one provider cancellation after the final read',
  async (f) => {
    const current = await running(f, code);
    const control = await cancel(f, current.jobId);
    const { controller, calls } = f.actions.adapter(code.id);
    const read = controller.getRun;
    let advance!: () => void;
    const bothChecked = new Promise<void>((resolve) => {
      advance = resolve;
    });
    let open!: () => void;
    const bothReady = new Promise<void>((resolve) => {
      open = resolve;
    });
    let lookups = 0;
    controller.getRun = async (input) => {
      const result = await read(input);
      // First two reads are getStatus, next two are cancel's final identity checks.
      lookups++;
      if (lookups <= 2) {
        if (lookups === 2) advance();
        await bothChecked;
      } else {
        if (lookups === 4) open();
        await bothReady;
      }
      return result;
    };
    const states = await Promise.all(
      [0, 1].map(() => processExecutionControl(control, f.deps)),
    );
    expect(states.map((value) => value.status).sort()).toEqual([
      'retry',
      'skipped',
    ]);
    expect(calls.cancelRun).toBe(1);
    const request = await db.executionCancellationRequest.findUniqueOrThrow({
      where: { executionId: current.executionId },
    });
    expect(request.status).toBe('DISPATCHED');
    expect(request.attemptCount).toBe(1);
    current.run.cancelled = true;
    expect((await processExecutionControl(control, f.deps)).status).toBe(
      'completed',
    );
    expect((await f.stored(current.jobId)).status).toBe('CANCELLED');
    expect(calls.cancelRun).toBe(1);
  },
);

// Seed the v1 state using the still-supported, separate Attempt and Execution
// primitives. No phase-two worker or router has processed these four events.
isolated(
  'P2-G06 v1 queued, bound, cancelled and completed rows survive a fresh Worker',
  async (f) => {
    const queued = await f.submit(smoke);
    const cancelled = await f.submit(code);
    await requestJobCancellation(db, {
      jobId: cancelled,
      requestedByActorId: f.actorId,
    });
    async function baseline() {
      const jobId = await f.submit(smoke);
      const job = await f.stored(jobId);
      const attempt = await beginJobAttempt(db, jobId);
      if (!attempt) throw new Error('Missing baseline attempt');
      const bootstrap = createExecutionBootstrapCapability();
      const snapshot = createExecutionCapabilitySnapshot(
        resolveExecutionCapability(smoke.id),
      );
      expect(snapshot.policyHash).toBe(smoke.policyHash);
      const execution = await startExecution(db, {
        attemptId: attempt.id,
        capabilitySnapshot: snapshot,
        bootstrapCapabilityHash: bootstrap.hash,
        bootstrapExpiresAt: new Date(Date.now() + 300_000),
        callbackExpiresAt: new Date(Date.now() + 1_020_000),
      });
      expect(
        await tryClaimConversation(
          redis,
          job.conversationKey,
          execution.id,
          1_020_000,
        ),
      ).toBe(true);
      const runId = f.actions.restoreRun(execution.id, smoke);
      const bound = await consumeExecutionBootstrapCapability(
        db,
        execution.id,
        bootstrap.value,
        BigInt(runId),
        1,
        new Date(),
        { smokeWorkspaceId: f.scope.workspaceId },
      );
      expect(bound).toBe(true);
      return { jobId, executionId: execution.id, runId, attemptId: attempt.id };
    }
    const active = await baseline();
    const finished = await baseline();
    const prior = runnerGateway(f, finished.executionId);
    const reference = (
      await db.invocation.findUniqueOrThrow({
        where: { id: (await f.stored(finished.jobId)).invocationId },
        select: { sourceEventId: true },
      })
    ).sourceEventId
      .split(':')
      .at(-1);
    expect(
      (
        await prior.request('callback', {
          attemptId: finished.attemptId,
          result: { status: 'COMPLETED', answerText: `42 | ${reference}` },
        })
      ).status,
    ).toBe(202);
    await db.executionCallbackClaim.update({
      where: { executionId: active.executionId },
      data: { expiresAt: new Date(Date.now() - 500) },
    });
    f.deps.router = f.actions.makeRouter();
    const { jobs } = f.startQueues();
    const ids = [queued, active.jobId, cancelled, finished.jobId];
    for (const id of ids)
      await eventually(
        async () => (await jobs.getJob(`${id}-0`))?.isCompleted() ?? false,
      );
    await eventually(() => f.actions.adapter(smoke.id).calls.lookup > 0);
    const saved = await Promise.all(ids.map((id) => f.stored(id)));
    expect(saved.map((job) => job.status)).toEqual([
      'RUNNING',
      'RUNNING',
      'CANCELLED',
      'COMPLETED',
    ]);
    expect(saved.map((job) => job.currentAttemptNumber)).toEqual([1, 1, 0, 1]);
    expect(saved[1]?.attempts[0]?.execution?.externalRunId).toBe(
      BigInt(active.runId),
    );
    expect(f.actions.adapter(smoke.id).calls.start).toBe(1);
    expect(f.actions.runs.size).toBe(3);
    expect(await f.owner((await f.stored(active.jobId)).conversationKey)).toBe(
      active.executionId,
    );
    // The existing Run becomes terminal after the first reconciliation.
    // The restarted worker must consume the original claim and release its lease.
    f.actions.runFor(active.executionId).run.cancelled = true;
    await eventually(
      async () => (await f.stored(active.jobId)).status === 'CANCELLED',
    );
    const settled = await f.stored(active.jobId);
    expect(settled.currentAttemptNumber).toBe(1);
    expect(settled.attempts).toHaveLength(1);
    const original = settled.attempts[0];
    expect(original?.id).toBe(active.attemptId);
    expect(original?.status).toBe('CANCELLED');
    expect(original?.execution?.id).toBe(active.executionId);
    expect(original?.execution?.status).toBe('CANCELLED');
    expect(original?.execution?.externalRunId).toBe(BigInt(active.runId));
    expect(original?.execution?.callbackClaim?.usedAt).toBeInstanceOf(Date);
    await eventually(
      async () => (await f.owner(settled.conversationKey)) === null,
    );
    expect(f.actions.adapter(smoke.id).calls.start).toBe(1);
    expect(f.actions.runs.size).toBe(3);
    expect(
      f.actions.traces.every(
        ({ calls }) => calls.valid && calls.cancelRun === 0,
      ),
    ).toBe(true);
  },
);
