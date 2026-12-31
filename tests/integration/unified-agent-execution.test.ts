import { afterAll, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { executeQueuedGitHubActionsJob } from '../../apps/worker/src/execute-job';
import { processExecutionControl } from '../../apps/worker/src/execution-control';
import { startGitHubActionsExecutionReconciler } from '../../apps/worker/src/github-actions-execution-reconciler';
import { createGitHubActionsQueueProcessor } from '../../apps/worker/src/github-actions-queue-processor';
import { createWorkerExecutionRouter } from '../../apps/worker/src/worker-bootstrap';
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
  claimExecutionCancellationDispatch,
  confirmExecutionCancellationDispatch,
  consumeExecutionBootstrapCapability,
  createExecutionBootstrapCapability,
  createLarkRepositoryAnalysis,
  createOrGetInvocationJob,
  createOrGetLarkMessage,
  enqueueCodexSmoke,
  enqueueInvocationJob,
  finishLarkProcessing,
  getExecutionCancellationControl,
  getQueuedExecutionAuthority,
  getQueuedExecutionJob,
  invocationJobData,
  Prisma,
  type PrismaClient,
  reconcileExpiredExecutionBootstraps,
  recordExecutionCancellationAttempt,
  releaseConversationClaim,
  requestJobCancellation,
  saveGitHubIdentityBinding,
  settleOverdueBoundExecutions,
  startExecution,
  startQueuedJobExecution,
  tryClaimConversation,
} from '../../packages/db/src';
import {
  createGitHubAppWorkflowController,
  GitHubRequestError,
} from '../../packages/github/dist/index.js';
import {
  type ExpectedExecution,
  executionMatrix,
  syntheticRepository,
} from '../fixtures/execution-matrix';
import {
  verifyAgentSupplement,
  verifyReferenceSteps,
} from '../fixtures/feishu-agent';
import {
  agent,
  analysis,
  answer,
  code,
  db,
  type ExecutionFixture,
  eventually,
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

function analysisView() {
  return {
    files: [{ path: 'src/control.ts', lines: 5 }],
    sourceBytes: 100,
    toolCalls: 1,
    softLimitReached: false,
    visitedPathHashes: ['b'.repeat(64)],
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
  source: 'INTERNAL' | 'FEISHU' | 'GITHUB';
  unknownWrite?: boolean;
}[] = [
  { row: smoke, source: 'INTERNAL' },
  { row: qa, source: 'FEISHU' },
  { row: agent, source: 'FEISHU' },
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
      const payload: unknown = await bootstrap.json();
      expect(payload).toMatchObject({ attemptId: attempt.id });
      if (row === smoke)
        expect(payload).toMatchObject({ smokeReference: reference });
      if (row === qa) expect(payload).toMatchObject({ instruction: question });
      if (row === agent)
        expect(payload).toEqual({
          executionId: execution.id,
          attemptId: attempt.id,
          supplementVersion: 1,
        });
      if (row.id.startsWith('codex.'))
        expect((await gateway.bootstrap()).status).toBe(404);
      if (row === analysis) {
        expect(payload).toMatchObject({ request: { commit: fixedCommit } });
        expect((await gateway.request('start')).status).toBe(200);
        const view = analysisView();
        expect((await gateway.request('view', view)).status).toBe(202);
        expect((await gateway.request('view', view)).status).toBe(409);
      }
      const bound = (await f.stored(jobId)).attempts[0]?.execution;
      expect(bound?.externalRunId).toBe(BigInt(gateway.runId));
      expect(bound?.externalRunAttempt).toBe(1);
      const session = await gateway.session();
      expect((await session.crossProxy()).status).toBe(401);
      if (row !== agent)
        expect(
          (
            await session.reference({
              name: 'cli_help',
              arguments: { command: 'docs' },
            })
          ).status,
        ).toBe(403);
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
        if (row === agent) {
          expect((await gateway.request('callback', result)).status).toBe(400);
          result = await verifyReferenceSteps(f, gateway, session, attemptId);
        }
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
      if (row === qa || row === agent || row === office) {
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
          {
            messageId: reference,
            scoped: true,
            exactAnswer: row === qa || row === agent,
          },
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
    const queued = await f.message(id);
    expect(queued.kind).toBe('CHAT');
    expect(queued.invocation.job).toBeNull();
    expect(f.receipts.reactions).toHaveLength(0);
    const results = await Promise.all([f.respond(), f.respond()]);
    expect(results.filter((result) => result === 'codex')).toHaveLength(1);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(f.receipts.reactions).toEqual([id]);
    const first = await f.message(id);
    expect(first.invocationId).toBe(queued.invocationId);
    expect(first.id).toBe(queued.id);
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
  'P2-B07 failed responder outbox keeps the original message and rolls back the entire dispatch',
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
    await f.receive(id);
    const original = await f.message(id);
    expect(await f.respond(failing)).toBe('stopped');
    expect(interrupted).toBe(1);
    expect(await db.invocation.count({ where: { workspaceId } })).toBe(1);
    expect(
      await db.larkMessage.count({
        where: {
          appId: f.scope.appId,
          processingState: 'FAILED',
          codexEffort: null,
          codexCardDelivery: 'SKIPPED',
        },
      }),
    ).toBe(1);
    expect(await db.job.count({ where: { invocation: { workspaceId } } })).toBe(
      0,
    );
    expect(f.replies).toHaveLength(0);
    for (const row of [qa, agent, office]) {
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
    expect(await f.respond()).toBeNull();
    expect(await f.message(id)).toEqual(original);
    expect(f.receipts.reactions).toEqual([id]);
    expect(
      await db.outboxEvent.count({
        where: { job: { invocation: { workspaceId } } },
      }),
    ).toBe(0);
    expect(
      await db.auditEvent.count({
        where: { workspaceId, action: 'lark.responder_failed' },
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

async function rebindCommentAuthor(f: ExecutionFixture) {
  // Even a matching login and a permitted replacement account cannot
  // authorize the original signed comment.
  return saveGitHubIdentityBinding(f.prisma, {
    state: {
      workspaceId: f.scope.workspaceId,
      actorId: f.actorId,
      expectedLarkOpenId: f.senderOpenId,
    },
    githubUserId: '1702',
    githubLogin: 'synthetic',
  });
}

isolated(
  'P2-PR R01 original comment author is immutable across replay and dispatch',
  async (f) => {
    const reference = crypto.randomUUID();
    const jobId = await f.submit(code, reference);
    const { invocationId } = await f.stored(jobId);
    const saved = await db.invocation.findUniqueOrThrow({
      where: { id: invocationId },
      select: { githubCommentAuthorId: true },
    });
    expect(saved.githubCommentAuthorId).toBe('1701');
    // Await Prisma's lazy operation directly. Only the immutable-author
    // trigger counts as the expected rejection, not an arbitrary DB failure.
    let rejectedByTrigger = false;
    try {
      await db.invocation.update({
        where: { id: invocationId },
        data: { githubCommentAuthorId: '1702' },
      });
    } catch (error) {
      rejectedByTrigger =
        error instanceof Error &&
        error.message.includes('GITHUB_COMMENT_AUTHOR_IMMUTABLE');
    }
    expect(rejectedByTrigger).toBe(true);
    expect(
      await db.invocation.findUniqueOrThrow({
        where: { id: invocationId },
        select: { githubCommentAuthorId: true },
      }),
    ).toEqual(saved);
    expect(await f.submit(code, reference)).toBe(jobId);
    expect(f.permission.reads).toBe(2);
    expect((await f.dispatch(jobId)).status).toBe('dispatched');
    expect((await f.dispatch(jobId)).status).toBe('skipped');
    expect(f.permission.reads).toBe(3);
    expect(f.actions.adapter(code.id).calls.start).toBe(1);
    await claimed(f, jobId, code);
  },
);

isolated(
  'P2-PR R02 rebind before the first queue read never borrows new write permission',
  async (f) => {
    const jobId = await f.submit(code);
    expect(await rebindCommentAuthor(f)).toBe(true);
    let reads = 0;
    f.deps.codePermissionReader.read = async () => {
      reads++;
      return 'write' as const;
    };
    await rejected(f, jobId);
    expect(reads).toBe(0);
    expect(
      await db.auditEvent.findFirst({
        where: { jobId, action: 'job_rejected_by_execution_policy' },
        select: { metadata: true },
      }),
    ).toEqual({ metadata: { reason: 'EXECUTION_AUTHORITY_DENIED' } });
  },
);

isolated(
  'P2-PR R02 rebind during admission invalidates the earlier permission lookup',
  async (f) => {
    const read = f.deps.codePermissionReader.read;
    let rebound = false;
    f.deps.codePermissionReader.read = async (identity) => {
      const allowed = await read(identity);
      rebound = await rebindCommentAuthor(f);
      return allowed;
    };
    expect((await f.receiveGitHub(crypto.randomUUID())).status).toBe(403);
    expect(rebound).toBe(true);
    expect(
      await db.invocation.count({
        where: { workspaceId: f.scope.workspaceId },
      }),
    ).toBe(0);
    expect(f.actions.runs.size).toBe(0);
  },
);

for (const change of ['rebind', 'repository'] as const) {
  isolated(
    `P2-PR R03 ${change} after permission lookup rolls back the claim`,
    async (f) => {
      const jobId = await f.submit(code);
      const read = f.deps.codePermissionReader.read;
      let changed = false;
      f.deps.codePermissionReader.read = async (identity) => {
        const permission = await read(identity);
        if (permission !== 'write') return null;
        changed =
          change === 'rebind'
            ? await rebindCommentAuthor(f)
            : (
                await db.workspaceRepository.updateMany({
                  where: {
                    workspaceId: f.scope.workspaceId,
                    providerRepositoryId: identity.repositoryId,
                  },
                  data: { enabled: false },
                })
              ).count === 1;
        return permission;
      };
      await rejected(f, jobId);
      expect(changed).toBe(true);
      expect(f.permission.reads).toBe(2);
      expect(
        await db.auditEvent.findFirst({
          where: { jobId, action: 'job_rejected_by_execution_policy' },
          select: { metadata: true },
        }),
      ).toEqual({ metadata: { reason: 'QUEUED_EXECUTION_BINDING_CHANGED' } });
      expect(
        await db.executionCallbackClaim.count({
          where: { execution: { attempt: { jobId } } },
        }),
      ).toBe(0);
    },
  );
}

for (const reason of ['revoked', 'unlinked', 'legacy'] as const) {
  isolated(
    `P2-PR R04 fail closed for ${reason} original comment authority`,
    async (f) => {
      let jobId: string;
      if (reason === 'legacy') {
        // Construct a genuine pre-migration row without ever updating its author.
        const event = crypto.randomUUID();
        const repositoryId = syntheticRepository(code).repositoryId;
        const conversationKey = `github:${repositoryId}:${event}`;
        jobId = await db.$transaction(async (tx) => {
          const invocation = await tx.invocation.create({
            data: {
              workspaceId: f.scope.workspaceId,
              actorId: f.actorId,
              source: 'GITHUB',
              anchor: 'PULL_REQUEST',
              repositoryId,
              sourceEventId: event,
              conversationKey,
              receivedAt: new Date(),
              instruction: 'Synthetic legacy task',
              job: {
                create: invocationJobData(
                  conversationKey,
                  event,
                  createAdmittedSnapshot(code.id, 'github'),
                ),
              },
            },
            select: { job: { select: { id: true } } },
          });
          if (!invocation.job) throw new Error('Missing legacy Job');
          await enqueueInvocationJob(tx, invocation.job.id);
          return invocation.job.id;
        });
      } else {
        jobId = await f.submit(code);
        if (reason === 'revoked') f.permission.allowed = false;
        else
          await db.workspaceMember.update({
            where: { id: f.actorId },
            data: { githubUserId: null },
          });
      }
      await rejected(f, jobId);
      expect(f.permission.reads).toBe(
        reason === 'legacy' ? 0 : reason === 'revoked' ? 2 : 1,
      );
    },
  );
}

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
  '工具往返不提前消费新补充，跨轮凭据、历史和未交还结果的回调均拒绝',
  verifyAgentSupplement,
);

isolated('F03 已开窗的同线程补充到达原问答，不能再次分诊入队', async (f) => {
  const root = crypto.randomUUID();
  const job = await f.submit(qa, root);
  const active = await f.dispatch(job);
  if (!active.executionId || !active.attemptId)
    throw new Error('Missing execution');
  const followup = '请同时解释任务重放的影响。';
  const gateway = runnerGateway(f, active.executionId, false, followup);
  expect((await gateway.bootstrap()).status).toBe(200);
  const next = crypto.randomUUID();
  await f.receive(next, followup, true, f.prisma, root);
  const child = await f.message(next);
  expect(child.kind).toBe('SUPPLEMENT');
  expect(child.invocation.job).toBeNull();
  expect(await f.respond()).toBeNull();
  const session = await gateway.session();
  expect((await session.model()).status).toBe(200);
  expect(gateway.calls.safe).toBe(true);
  expect(
    await (
      await gateway.request('codex/session', {
        attemptId: active.attemptId,
        completedGeneration: 1,
      })
    ).json(),
  ).toEqual({ final: true });
  expect(
    (
      await gateway.request('callback', {
        attemptId: active.attemptId,
        generation: 1,
        result: { status: 'COMPLETED', answerText: answer },
      })
    ).status,
  ).toBe(202);
  expect(
    await f.prisma.larkMessage.count({
      where: {
        id: child.id,
        supplementState: 'CONSUMED',
        responderBinding: null,
        supplementExecutionId: active.executionId,
      },
    }),
  ).toBe(1);
  expect(
    await f.prisma.job.count({
      where: { invocation: { workspaceId: f.scope.workspaceId } },
    }),
  ).toBe(1);
  expect(f.actions.runs.size).toBe(1);
});

isolated(
  'P2-C04 same-thread FIFO and independent thread progress',
  async (f) => {
    const root = crypto.randomUUID();
    const first = await f.submit(qa, root);
    const next = crypto.randomUUID();
    await f.receive(next, question, true, f.prisma, root);
    expect(await f.respond()).toBe('codex');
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

async function running(
  f: ExecutionFixture,
  row: ExpectedExecution,
  reference = crypto.randomUUID(),
) {
  const jobId = await f.submit(row, reference);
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

async function expectSingleClosure(
  f: ExecutionFixture,
  jobId: string,
  status: 'FAILED' | 'TIMED_OUT',
) {
  const job = await f.stored(jobId);
  expect(job.status).toBe('FAILED');
  expect(job.currentAttemptNumber).toBe(1);
  expect(job.attempts).toHaveLength(1);
  const attempt = job.attempts[0];
  expect(attempt?.status).toBe('FAILED');
  expect(attempt?.execution?.status).toBe(status);
  expect(attempt?.execution?.externalRunAttempt).toBe(1);
  expect(attempt?.execution?.callbackClaim?.usedAt).toBeInstanceOf(Date);
  expect(
    await db.auditEvent.count({
      where: { jobId, action: 'execution.closed_without_callback' },
    }),
  ).toBe(1);
  expect(
    await db.outboxEvent.count({
      where: { jobId, kind: 'JOB_ENQUEUE' },
    }),
  ).toBe(1);
  const releases = await db.outboxEvent.findMany({
    where: { jobId, kind: 'EXECUTION_CONVERSATION_RELEASE' },
    select: { id: true, queueSequence: true },
  });
  expect(releases).toEqual([{ id: expect.any(String), queueSequence: 1 }]);
  if (!releases[0]) throw new Error('Missing release');
  return { outboxEventId: releases[0].id };
}

for (const row of [code, analysis]) {
  isolated(
    `P2-PR ${row === code ? 'R05' : 'R06'} missing callback after rerun: ${row.id}`,
    async (f) => {
      const reference = crypto.randomUUID();
      const active = await running(f, row, reference);
      const { job, execution } = await claimed(f, active.jobId, row);
      if (row === analysis) {
        await finishLarkProcessing(db, {
          workspaceId: f.scope.workspaceId,
          id: (await f.message(reference)).id,
          state: 'WAITING_ANALYSIS',
        });
        await f.poll(syntheticRepository(row).repository);
        expect(f.replies).toHaveLength(1);
      }
      const { controller, calls } = f.actions.adapter(row.id);
      const read = controller.getRun;
      const attempts: (number | undefined)[] = [];
      controller.getRun = async (input) => {
        const saved = await read(input);
        attempts.push(input.runAttempt);
        return {
          ...saved,
          runAttempt: input.runAttempt ?? 2,
          status: 'completed',
          conclusion: input.runAttempt === 1 ? 'success' : 'cancelled',
        };
      };
      const reconciler = startGitHubActionsExecutionReconciler(
        {
          ...f.deps,
          now: () => execution.callbackClaim!.expiresAt,
        },
        60_000,
      );
      try {
        await eventually(
          async () => (await f.stored(job.id)).status === 'FAILED',
        );
        expect(attempts).toEqual([1]);
        expect(
          await db.execution.findUniqueOrThrow({
            where: { id: active.executionId },
            select: {
              failureCategory: true,
              retryable: true,
              externalRunId: true,
            },
          }),
        ).toEqual({
          failureCategory: 'CALLBACK_REJECTED',
          retryable: false,
          externalRunId: BigInt(active.gateway.runId),
        });
        const release = await expectSingleClosure(f, job.id, 'FAILED');
        expect(await f.owner(job.conversationKey)).toBe(active.executionId);
        await processExecutionControl(release, f.deps);
        expect(await f.owner(job.conversationKey)).toBeNull();
        expect(calls.cancelRun).toBe(0);
        expect(calls.start).toBe(1);
        if (row === analysis) {
          expect(
            await db.repositoryAnalysis.findUniqueOrThrow({
              where: { jobId: job.id },
              select: {
                resultStatus: true,
                reportEncrypted: true,
                finishedAt: true,
                receiptState: true,
              },
            }),
          ).toEqual({
            resultStatus: 'failed',
            reportEncrypted: null,
            finishedAt: execution.callbackClaim!.expiresAt,
            receiptState: 'SENT',
          });
          await f.poll(syntheticRepository(row).repository);
          await f.poll(syntheticRepository(row).repository);
          expect(f.replies).toHaveLength(2);
          expect(
            f.replies.every(
              (reply) => reply.scoped && reply.messageId === reference,
            ),
          ).toBe(true);
          expect((await f.message(reference)).finalReply).toBe('SENT');
        }
      } finally {
        reconciler.stop();
      }
    },
  );
}

for (const row of [code, analysis]) {
  for (const failure of ['error', 'unknown', 'stalled'] as const) {
    isolated(
      `P2-PR R07 finite local deadline: ${row.id} / ${failure}`,
      async (f) => {
        const thread = crypto.randomUUID();
        const active = await running(f, row, thread);
        const { job, execution } = await claimed(f, active.jobId, row);
        const next = await f.submit(
          code,
          crypto.randomUUID(),
          row === analysis,
          thread,
        );
        expect((await f.stored(next)).conversationKey).toBe(
          job.conversationKey,
        );
        expect((await f.dispatch(next)).status).toBe('deferred');
        const start = execution.callbackClaim!.expiresAt.getTime();
        const deadline = start + 5 * 60_000;
        let current = new Date(start);
        const { controller, calls } = f.actions.adapter(row.id);
        const read = controller.getRun;
        let resume!: () => void;
        const blocked = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const lookups: (number | undefined)[] = [];
        controller.getRun = async (input) => {
          const saved = await read(input);
          lookups.push(input.runAttempt);
          if (failure === 'error') throw new Error('Synthetic lookup failure');
          if (failure === 'stalled' && lookups.length === 2) {
            await blocked;
            return { ...saved, status: 'completed', conclusion: 'success' };
          }
          return { ...saved, status: 'waiting', conclusion: null };
        };
        const leaseKey = `deepauto:conversation:${job.conversationKey}`;
        await redis.pexpire(leaseKey, 30_000);
        const reconciler = startGitHubActionsExecutionReconciler(
          {
            ...f.deps,
            now: () => current,
          },
          60_000,
        );
        let pending: Promise<number> | undefined;
        try {
          await eventually(() => lookups.length === 1);
          expect(await redis.pttl(leaseKey)).toBeGreaterThan(30_000);
          current = new Date(deadline - 1);
          pending = reconciler.reconcileOnce();
          await eventually(() => lookups.length === 2);
          if (failure !== 'stalled') expect(await pending).toBe(0);
          expect((await f.stored(job.id)).status).toBe('RUNNING');
          expect(await f.owner(job.conversationKey)).toBe(active.executionId);
          current = new Date(deadline);
          expect(await reconciler.reconcileOnce()).toBe(1);
          const release = await expectSingleClosure(f, job.id, 'TIMED_OUT');
          expect(
            await db.execution.findUniqueOrThrow({
              where: { id: active.executionId },
              select: {
                retryable: true,
                failureCategory: true,
                finishedAt: true,
              },
            }),
          ).toEqual({
            retryable: false,
            failureCategory: 'TIMEOUT',
            finishedAt: current,
          });
          if (row === analysis) {
            expect(
              await db.repositoryAnalysis.findUniqueOrThrow({
                where: { jobId: job.id },
                select: {
                  resultStatus: true,
                  finishedAt: true,
                  reportEncrypted: true,
                },
              }),
            ).toEqual({
              resultStatus: 'failed',
              finishedAt: current,
              reportEncrypted: null,
            });
          }
          expect(await f.owner(job.conversationKey)).toBeNull();
          expect((await f.dispatch(job.id)).status).toBe('skipped');
          expect(calls.start).toBe(1);
          expect(lookups).toEqual([1, 1]);
          expect(calls.cancelRun).toBe(0);
          const successor = await f.dispatch(next);
          expect(successor.status).toBe('dispatched');
          if (!successor.executionId)
            throw new Error('Missing successor execution');
          resume();
          expect(await pending).toBe(0);
          expect(await reconciler.reconcileOnce()).toBe(0);
          await processExecutionControl(release, f.deps);
          expect(await f.owner(job.conversationKey)).toBe(
            successor.executionId,
          );
          await expectSingleClosure(f, job.id, 'TIMED_OUT');
        } finally {
          resume();
          reconciler.stop();
          await pending;
        }
      },
    );
  }
}

isolated(
  'P2-PR R08 late callback, concurrent reconciliation and stale cancellation cannot affect the successor',
  async (f) => {
    const thread = crypto.randomUUID();
    const active = await running(f, code, thread);
    const next = await f.submit(code, crypto.randomUUID(), false, thread);
    const job = await f.stored(active.jobId);
    const control = await cancel(f, job.id);
    const { controller, calls } = f.actions.adapter(code.id);
    const read = controller.getRun;
    const attempts: (number | undefined)[] = [];
    let finished = false;
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    controller.getRun = async (input) => {
      const run = await read(input);
      attempts.push(input.runAttempt);
      if (input.runAttempt === undefined) return { ...run, runAttempt: 2 };
      if (!finished) return run;
      await blocked;
      return { ...run, status: 'completed', conclusion: 'success' };
    };
    expect((await processExecutionControl(control, f.deps)).status).toBe(
      'failed',
    );
    expect(attempts).toEqual([1, undefined]);
    expect(calls.cancelRun).toBe(0);
    expect((await f.stored(job.id)).status).toBe('RUNNING');
    finished = true;
    await db.executionCallbackClaim.update({
      where: { executionId: active.executionId },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    const workers = [1, 2].map(() =>
      startGitHubActionsExecutionReconciler(f.deps, 60_000),
    );
    try {
      await eventually(() => attempts.length === 4);
      // The Run is still bound, but the callback claim already expired.
      expect(
        (await active.gateway.request('callback', codeResult(active.attemptId)))
          .status,
      ).toBe(409);
      resume();
      await eventually(
        async () => (await f.stored(job.id)).status === 'FAILED',
      );
      const release = await expectSingleClosure(f, job.id, 'FAILED');
      await processExecutionControl(release, f.deps);
      const successor = await f.dispatch(next);
      expect(successor.status).toBe('dispatched');
      if (!successor.executionId)
        throw new Error('Missing successor execution');
      expect((await f.stored(next)).conversationKey).toBe(job.conversationKey);
      const before = await f.stored(job.id);
      await Promise.all([
        processExecutionControl(release, f.deps),
        processExecutionControl(control, f.deps),
        ...workers.map((worker) => worker.reconcileOnce()),
      ]);
      expect(
        (await active.gateway.request('callback', codeResult(active.attemptId)))
          .status,
      ).toBe(404);
      expect(await f.stored(job.id)).toEqual(before);
      expect(await f.owner(job.conversationKey)).toBe(successor.executionId);
      expect(attempts).toEqual([1, undefined, 1, 1]);
      expect(calls.cancelRun).toBe(0);
      expect(calls.start).toBe(2);
      await expectSingleClosure(f, job.id, 'FAILED');
    } finally {
      resume();
      for (const worker of workers) worker.stop();
    }
  },
);

for (const row of [code, analysis]) {
  isolated(
    `P2-PR R08 successful workflow alone cannot win a cancellation race: ${row.id}`,
    async (f) => {
      const active = await running(f, row);
      const control = await cancel(f, active.jobId);
      const { controller, calls } = f.actions.adapter(row.id);
      const read = controller.getRun;
      controller.getRun = async (input) => ({
        ...(await read(input)),
        status: 'completed',
        conclusion: 'success',
      });
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'skipped',
      );
      await claimed(f, active.jobId, row);
      expect(calls.cancelRun).toBe(0);
    },
  );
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
      const agentSession =
        row === agent ? await active.gateway.session() : undefined;
      if (agentSession) expect((await agentSession.model()).status).toBe(200);
      f.deps.feishuCodexEnabled = false;
      f.deps.analysisEnabled = false;
      f.deps.smokeWorkspaceId = '';
      const control = await cancel(f, active.jobId);
      if (agentSession) {
        expect(
          (
            await agentSession.reference({
              name: 'cli_help',
              arguments: { command: 'docs' },
            })
          ).status,
        ).toBe(403);
      }
      const repeat = await cancel(f, active.jobId);
      expect(repeat).toEqual(control);
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'retry',
      );
      const request = await db.executionCancellationRequest.findUniqueOrThrow({
        where: { executionId: active.executionId },
      });
      expect(request.status).toBe(
        row.id.startsWith('codex.') ? 'REQUESTED' : 'DISPATCHED',
      );
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'retry',
      );
      expect(trace.cancelRun).toBe(row.id.startsWith('codex.') ? 0 : 1);
      active.run.cancelled = true;
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'completed',
      );
      expect((await processExecutionControl(control, f.deps)).status).toBe(
        'skipped',
      );
      expect((await f.stored(active.jobId)).status).toBe('CANCELLED');
      expect((await f.stored(active.jobId)).attempts).toHaveLength(1);
      expect(trace.cancelRun).toBe(row.id.startsWith('codex.') ? 0 : 1);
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
        row === qa ||
        row === agent ||
        row === office ||
        row.id === 'codex.feishu-native.v1' ||
        row.id === 'codex.feishu-native.v2'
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
          ((row === qa ||
            row === agent ||
            row === office ||
            row.id === 'codex.feishu-native.v1' ||
            row.id === 'codex.feishu-native.v2') &&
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
    ] as const) {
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

async function completeOriginalCodeRun(f: ExecutionFixture, jobId: string) {
  const { attempt, execution } = await claimed(f, jobId, code);
  const gateway = runnerGateway(f, execution.id);
  expect(execution.externalRunId).toBe(BigInt(gateway.runId));
  expect(execution.externalRunAttempt).toBe(1);
  expect(f.actions.runs.size).toBe(1);
  expect(f.actions.adapter(code.id).calls.start).toBe(1);
  expect(
    await db.outboxEvent.findMany({
      where: { jobId },
      select: { kind: true, queueSequence: true },
    }),
  ).toEqual([{ kind: 'JOB_ENQUEUE', queueSequence: 0 }]);
  expect(
    (await gateway.request('callback', codeResult(attempt.id))).status,
  ).toBe(202);
  const finished = await f.stored(jobId);
  expect(finished.attempts).toHaveLength(1);
  expect([
    finished.status,
    finished.attempts[0]?.status,
    finished.attempts[0]?.execution?.status,
  ]).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
  expect(
    await db.outboxEvent.count({
      where: { jobId, kind: 'EXECUTION_CONVERSATION_RELEASE' },
    }),
  ).toBe(1);
}

for (const source of ['GITHUB', 'FEISHU'] as const) {
  isolated(
    `P2-PR-05 Z03 the ${source} queue preserves a Run bound before dispatch returns 503`,
    async (f) => {
      const jobId = await f.submit(
        code,
        crypto.randomUUID(),
        source === 'FEISHU',
      );
      const { controller } = f.actions.adapter(code.id);
      const dispatch = controller.dispatch;
      const receipts: number[] = [];
      controller.dispatch = async (input) => {
        await dispatch(input);
        const gateway = runnerGateway(f, input.inputs!.execution_id!);
        receipts.push((await gateway.bootstrap()).status);
        throw new GitHubRequestError('dispatch', 503, 'Synthetic outage');
      };
      const { jobs } = f.startQueues();
      await eventually(
        async () => (await jobs.getJob(`${jobId}-0`))?.isCompleted() ?? false,
      );
      expect((await f.stored(jobId)).invocation.source).toBe(source);
      expect(receipts).toEqual([200]);
      await completeOriginalCodeRun(f, jobId);
      expect(await jobs.getJob(`${jobId}-2`)).toBeUndefined();
    },
  );
}

for (const point of ['normal', 'disconnect', 'during-settlement'] as const) {
  isolated(
    `P2-PR-05 Z01 preserve the original code bootstrap: ${point}`,
    async (f) => {
      const jobId = await f.submit(code);
      const { controller } = f.actions.adapter(code.id);
      const dispatch = controller.dispatch;
      let executionId = '';
      let receipt = 0;
      controller.dispatch = async (input) => {
        await dispatch(input);
        executionId = input.inputs!.execution_id!;
        if (point !== 'during-settlement') {
          receipt = (await runnerGateway(f, executionId).bootstrap()).status;
          if (point === 'normal') return;
          throw new Error('Synthetic disconnect');
        }
        throw new GitHubRequestError('dispatch', 503, 'Synthetic outage');
      };
      // Bootstrap on a different connection after the failure transaction
      // already read the unbound execution. A pre-check alone cannot pass.
      const prisma = db.$extends({
        query: {
          execution: {
            async findFirst({ args, query }) {
              const row = await query(args);
              if (
                point === 'during-settlement' &&
                executionId &&
                args.where?.id === executionId &&
                row &&
                !receipt
              )
                receipt = (await runnerGateway(f, executionId).bootstrap())
                  .status;
              return row;
            },
          },
        },
      }) as unknown as PrismaClient;
      const outcome = await executeQueuedGitHubActionsJob(
        { jobId, workerId: crypto.randomUUID() },
        { ...f.deps, prisma },
      );
      expect(receipt).toBe(200);
      expect(outcome.status).toBe(
        point === 'normal' ? 'dispatched' : 'skipped',
      );
      await completeOriginalCodeRun(f, jobId);
    },
  );
}

for (const cancelled of [false, true]) {
  isolated(
    `P2-PR-05 Z01 dispatch failure retires the unclaimed bootstrap, cancellation=${cancelled}`,
    async (f) => {
      const jobId = await f.submit(code);
      const { controller } = f.actions.adapter(code.id);
      const dispatch = controller.dispatch;
      controller.dispatch = async (input) => {
        await dispatch(input);
        if (cancelled) await cancel(f, jobId);
        throw new GitHubRequestError('dispatch', 503, 'Synthetic outage');
      };
      const result = await f.dispatch(jobId);
      expect(result.status).toBe(cancelled ? 'failed' : 'retry_scheduled');
      if (!result.executionId) throw new Error('Missing failed execution');
      const late = runnerGateway(f, result.executionId);
      expect((await late.bootstrap()).status).toBe(404);
      const job = await f.stored(jobId);
      expect(await f.owner(job.conversationKey)).toBeNull();
      expect(job.attempts[0]?.execution?.externalRunId).toBeNull();
      expect(job.attempts[0]?.execution?.callbackClaim?.usedAt).toBeInstanceOf(
        Date,
      );
      expect(
        await db.outboxEvent.findMany({
          where: { jobId, kind: 'JOB_ENQUEUE' },
          orderBy: { queueSequence: 'asc' },
          select: { queueSequence: true },
        }),
      ).toEqual(
        cancelled
          ? [{ queueSequence: 0 }]
          : [{ queueSequence: 0 }, { queueSequence: 2 }],
      );
    },
  );
}

for (const row of [smoke, qa, agent, office]) {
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
                  : row === agent
                    ? { ...f.scope, agent: true as const }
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
      const where = { id: current.executionId };
      // 新 Agent 领取时已开启补充轮次。只清空能力会留下不合法的绑定，数据库必须拒绝。
      if (row === agent)
        await expect(
          Promise.resolve(db.execution.update({ where, data: empty })),
        ).rejects.toThrow('Execution_codex_supplement_phase_check');
      // 历史空快照早于补充协议，构造样本时也要移除该协议的运行状态。
      await db.execution.update({
        where,
        data: { ...empty, codexSupplementPhase: null },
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

type CancellationWindow = 'write-authorization' | 'final-read';

// Exercise the production control path through the last HTTP boundary.
// Leave the Gateway's own analysis identity reader independent of the probe.
function cancellationTransport(
  f: ExecutionFixture,
  active: Awaited<ReturnType<typeof running>>,
  row: typeof code | typeof analysis,
  pause: (stage: CancellationWindow) => Promise<void>,
  postStatus: number | 'lost' = 202,
  onPost?: () => Promise<void>,
) {
  const repository = syntheticRepository(row);
  const path = `/repos/${repository.repository}/actions/runs/${active.gateway.runId}`;
  const operations: string[] = [];
  const posts: { job: string; intent: string }[] = [];
  let latestAttempt = 1;
  let finalRead = false;
  let rejectWrite = false;
  const intent = async () =>
    (
      await db.executionCancellationRequest.findUniqueOrThrow({
        where: { executionId: active.executionId },
        select: { status: true },
      })
    ).status;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const client = createGitHubAppWorkflowController(
    {
      appId: '1',
      installationId: '2',
      privateKey: privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString(),
    },
    {
      fetch: async (url, init) => {
        const target = new URL(String(url)).pathname;
        if (target.endsWith('/access_tokens')) {
          const { permissions } = JSON.parse(String(init?.body));
          if (permissions.actions === 'write') {
            operations.push('write-authorization');
            await pause('write-authorization');
            if (rejectWrite) return new Response(null, { status: 403 });
            finalRead = true;
          }
          return Response.json({
            token: crypto.randomUUID(),
            expires_at: new Date(Date.now() + 600_000).toISOString(),
          });
        }
        if (
          target === path ||
          target === `${path}/attempts/1` ||
          (latestAttempt === 2 && target === `${path}/attempts/2`)
        ) {
          if (target !== path) operations.push('bound');
          else if (finalRead) {
            finalRead = false;
            operations.push('final-read');
            await pause('final-read');
          } else operations.push('latest');
          return Response.json({
            id: active.gateway.runId,
            run_attempt: target.endsWith('/attempts/1') ? 1 : latestAttempt,
            display_title: `${row.title} ${active.executionId}`,
            status: 'in_progress',
            conclusion: null,
            html_url: 'https://example.test/run',
          });
        }
        if (target !== `${path}/cancel` || init?.method !== 'POST')
          throw new Error('Unexpected synthetic control request');
        operations.push('cancel');
        posts.push({
          job: (await f.stored(active.jobId)).status,
          intent: await intent(),
        });
        await onPost?.();
        if (postStatus === 'lost') throw new Error('Synthetic response lost');
        return new Response(null, { status: postStatus });
      },
    },
  );
  const router = createWorkerExecutionRouter(repository, (profile) =>
    profile.id === row.id ? client : f.actions.adapter(profile.id).controller,
  );
  return {
    deps: { ...f.deps, router },
    operations,
    posts,
    intent,
    rerun() {
      latestAttempt++;
    },
    denyWrite() {
      rejectWrite = true;
    },
  };
}

const cancellationReads = [
  'bound',
  'latest',
  'write-authorization',
  'final-read',
];

for (const window of ['write-authorization', 'final-read'] as const) {
  for (const successor of [false, true]) {
    isolated(
      `P2-PR-06 ${successor ? 'Z04' : 'Z02'} callback during ${window} prevents a stale POST`,
      async (f) => {
        const thread = crypto.randomUUID();
        const active = await running(f, code, thread);
        const job = await f.stored(active.jobId);
        const next = successor
          ? await f.submit(code, crypto.randomUUID(), false, thread)
          : undefined;
        const control = await cancel(f, job.id);
        let receipt = 0;
        let nextOwner: string | undefined;
        let before = '';
        const probe = cancellationTransport(f, active, code, async (stage) => {
          if (window !== stage) return;
          before = await probe.intent();
          receipt = (
            await active.gateway.request(
              'callback',
              codeResult(active.attemptId),
            )
          ).status;
          if (!next) return;
          const release = await db.outboxEvent.findFirstOrThrow({
            where: { jobId: job.id, kind: 'EXECUTION_CONVERSATION_RELEASE' },
            select: { id: true },
          });
          await processExecutionControl({ outboxEventId: release.id }, f.deps);
          nextOwner = (await f.dispatch(next)).executionId;
          await processExecutionControl({ outboxEventId: release.id }, f.deps);
        });
        expect(
          (await processExecutionControl(control, probe.deps)).status,
        ).toBe('skipped');
        expect(before).toBe('DISPATCHED');
        expect(receipt).toBe(202);
        expect(await probe.intent()).toBe('SUPERSEDED');
        const saved = await f.stored(job.id);
        expect(saved.attempts).toHaveLength(1);
        expect([
          saved.status,
          saved.attempts[0]?.status,
          saved.attempts[0]?.execution?.status,
        ]).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
        expect(
          saved.attempts[0]?.execution?.callbackClaim?.usedAt,
        ).toBeInstanceOf(Date);
        expect(
          (await processExecutionControl(control, probe.deps)).status,
        ).toBe('skipped');
        expect(probe.operations).toEqual(cancellationReads);
        expect(probe.posts).toHaveLength(0);
        expect(await f.stored(job.id)).toEqual(saved);
        expect(
          await db.outboxEvent.count({
            where: { jobId: job.id, kind: 'EXECUTION_CONVERSATION_RELEASE' },
          }),
        ).toBe(1);
        if (next) {
          const nextJob = await f.stored(next);
          expect(nextJob.conversationKey).toBe(job.conversationKey);
          expect(nextJob.status).toBe('RUNNING');
          if (!nextOwner) throw new Error('Missing successor execution');
          expect(await f.owner(job.conversationKey)).toBe(nextOwner);
        }
      },
    );
  }

  isolated(
    `P2-PR-06 R08 analysis timeout during ${window} invalidates its cancellation`,
    async (f) => {
      const active = await running(f, analysis);
      const { execution } = await claimed(f, active.jobId, analysis);
      expect((await active.gateway.request('start')).status).toBe(200);
      expect(
        (await active.gateway.request('view', analysisView())).status,
      ).toBe(202);
      const control = await cancel(f, active.jobId);
      // Unlike code, analysis declines results once cancellation is requested.
      expect(
        (await active.gateway.request('callback', reportResult())).status,
      ).toBe(409);
      let closed: string[] = [];
      const probe = cancellationTransport(
        f,
        active,
        analysis,
        async (stage) => {
          if (stage === window)
            closed = await settleOverdueBoundExecutions(
              f.prisma,
              new Date(
                execution.callbackClaim!.expiresAt.getTime() + 5 * 60_000,
              ),
            );
        },
      );
      expect((await processExecutionControl(control, probe.deps)).status).toBe(
        'skipped',
      );
      expect(closed).toEqual([active.executionId]);
      expect(await probe.intent()).toBe('SUPERSEDED');
      expect(probe.operations).toEqual(cancellationReads);
      expect(probe.posts).toHaveLength(0);
      const release = await expectSingleClosure(f, active.jobId, 'TIMED_OUT');
      await processExecutionControl(release, f.deps);
      expect(
        await f.owner((await f.stored(active.jobId)).conversationKey),
      ).toBeNull();
      expect(
        await db.repositoryAnalysis.findUniqueOrThrow({
          where: { jobId: active.jobId },
          select: { resultStatus: true, reportEncrypted: true },
        }),
      ).toEqual({ resultStatus: 'failed', reportEncrypted: null });
    },
  );
}

for (const changed of ['run-attempt', 'intent'] as const) {
  isolated(
    `P2-PR-06 R08 a changed local ${changed} blocks cancellation even while the Job is running`,
    async (f) => {
      const active = await running(f, code);
      const control = await cancel(f, active.jobId);
      const probe = cancellationTransport(f, active, code, async (stage) => {
        if (stage !== 'final-read') return;
        // The provider still reports the original, active attempt. Change
        // just one local precondition without finishing the Job.
        if (changed === 'run-attempt') {
          await db.execution.update({
            where: { id: active.executionId, externalRunAttempt: 1 },
            data: { externalRunAttempt: 2 },
          });
        } else {
          await db.executionCancellationRequest.update({
            where: { executionId: active.executionId, status: 'DISPATCHED' },
            data: { status: 'FAILED' },
          });
        }
      });
      expect((await processExecutionControl(control, probe.deps)).status).toBe(
        'skipped',
      );
      expect(probe.operations).toEqual(cancellationReads);
      expect(probe.posts).toHaveLength(0);
      expect(await probe.intent()).toBe(
        changed === 'intent' ? 'FAILED' : 'DISPATCHED',
      );
      const { execution } = await claimed(f, active.jobId, code);
      expect(execution.externalRunId).toBe(BigInt(active.gateway.runId));
      expect(execution.externalRunAttempt).toBe(
        changed === 'run-attempt' ? 2 : 1,
      );
      expect(
        await db.outboxEvent.count({
          where: {
            jobId: active.jobId,
            kind: 'EXECUTION_CONVERSATION_RELEASE',
          },
        }),
      ).toBe(0);
    },
  );
}

for (const row of [code, analysis]) {
  for (const status of [202, 503]) {
    isolated(
      `P2-PR-06 Z02 ${row.id} sends one live cancellation even after a ${status} response`,
      async (f) => {
        const active = await running(f, row);
        const control = await cancel(f, active.jobId);
        const probe = cancellationTransport(
          f,
          active,
          row,
          async () => {},
          status,
        );
        expect(
          (await processExecutionControl(control, probe.deps)).status,
        ).toBe('retry');
        expect(await probe.intent()).toBe('DISPATCHED');
        expect(probe.operations).toEqual([...cancellationReads, 'cancel']);
        expect(
          (await processExecutionControl(control, probe.deps)).status,
        ).toBe('retry');
        expect(probe.operations).toEqual([
          ...cancellationReads,
          'cancel',
          'bound',
        ]);
        expect(probe.posts).toEqual([{ job: 'RUNNING', intent: 'DISPATCHED' }]);
        await claimed(f, active.jobId, row);
      },
    );
  }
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

async function cancellationRecord(executionId: string) {
  return db.executionCancellationRequest.findUniqueOrThrow({
    where: { executionId },
    select: {
      status: true,
      attemptCount: true,
      dispatchPhase: true,
      dispatchStallCount: true,
    },
  });
}

for (const row of [code, analysis]) {
  for (const window of ['write-authorization', 'final-read'] as const) {
    for (const scenario of ['single', 'reentry', 'rerun'] as const) {
      isolated(
        `P2-PR-07 V01 ${row.id} ${scenario} during ${window}`,
        async (f) => {
          const active = await running(f, row);
          const control = await cancel(f, active.jobId);
          const rerun = scenario === 'rerun';
          let observed:
            | Awaited<ReturnType<typeof cancellationRecord>>
            | undefined;
          let second: string | undefined;
          const probe = cancellationTransport(f, active, row, async (stage) => {
            if (stage !== window) return;
            if (scenario !== 'single')
              second = (await processExecutionControl(control, probe.deps))
                .status;
            observed = await cancellationRecord(active.executionId);
            if (rerun) probe.rerun();
          });
          const result = await processExecutionControl(control, probe.deps);
          expect(second).toBe(scenario === 'single' ? undefined : 'retry');
          expect(observed).toEqual({
            status: 'DISPATCHED',
            attemptCount: scenario === 'single' ? 0 : 1,
            dispatchPhase: 'RESERVED',
            dispatchStallCount: null,
          });
          expect(
            probe.operations.filter((op) => op === 'write-authorization'),
          ).toHaveLength(1);
          expect(probe.posts).toHaveLength(rerun ? 0 : 1);
          if (!rerun) {
            expect(result.status).toBe('retry');
            expect(probe.posts).toEqual([
              { job: 'RUNNING', intent: 'DISPATCHED' },
            ]);
            expect(await cancellationRecord(active.executionId)).toMatchObject({
              status: 'DISPATCHED',
              dispatchPhase: 'ACKNOWLEDGED',
              attemptCount: scenario === 'single' ? 1 : 2,
            });
            for (let i = 0; i < 5; i++)
              await processExecutionControl(control, probe.deps);
            expect(await cancellationRecord(active.executionId)).toMatchObject({
              status: 'FAILED',
              attemptCount: 5,
              dispatchPhase: 'ACKNOWLEDGED',
            });
            expect(
              await db.auditEvent.count({
                where: {
                  jobId: active.jobId,
                  action: 'execution_cancellation_reconciliation_exhausted',
                },
              }),
            ).toBe(1);
          } else {
            expect(result.status).toBe('failed');
            expect(await cancellationRecord(active.executionId)).toMatchObject({
              status: 'FAILED',
              dispatchPhase: 'ABORTED',
              attemptCount: 2,
            });
            expect(
              (await processExecutionControl(control, probe.deps)).status,
            ).toBe('skipped');
          }
          expect(await cancel(f, active.jobId)).toEqual(control);
          expect(
            await db.outboxEvent.count({
              where: { jobId: active.jobId, kind: 'EXECUTION_CANCEL' },
            }),
          ).toBe(1);
          expect(probe.posts).toHaveLength(rerun ? 0 : 1);
          await claimed(f, active.jobId, row);
        },
      );
    }

    isolated(
      `P2-PR-07 V02 ${row.id} duplicate queue ID during ${window} cannot take over`,
      async (f) => {
        const active = await running(f, row);
        const control = await cancel(f, active.jobId);
        let resume!: () => void;
        const waiting = new Promise<void>((resolve) => {
          resume = resolve;
        });
        let paused = false;
        const probe = cancellationTransport(f, active, row, async (stage) => {
          if (stage !== window) return;
          paused = true;
          await waiting;
        });
        f.deps.router = probe.deps.router;
        const { controls } = f.startQueues();
        const id = `execution-control-${control.outboxEventId}`;
        try {
          await eventually(() => paused);
          await controls.add('execution-control', control, { jobId: id });
          expect(await controls.getActiveCount()).toBe(1);
          expect(await controls.getWaitingCount()).toBe(0);
          expect(await cancellationRecord(active.executionId)).toEqual({
            status: 'DISPATCHED',
            attemptCount: 0,
            dispatchPhase: 'RESERVED',
            dispatchStallCount: 0,
          });
          expect(probe.posts).toHaveLength(0);
        } finally {
          resume();
        }
        await eventually(
          async () => (await controls.getJob(id))?.isDelayed() ?? false,
        );
        expect(probe.posts).toHaveLength(1);
        expect(await cancellationRecord(active.executionId)).toMatchObject({
          dispatchPhase: 'ACKNOWLEDGED',
          dispatchStallCount: 0,
          attemptCount: 1,
        });
        await claimed(f, active.jobId, row);
      },
    );
  }
}

// Drive the production control path with the two lease generations seen on
// either side of a stall. The independent V03 fixture also exercises BullMQ
// expiry with unmodified worker defaults in separate processes.
function controlLease(stalledCount: number, current = true) {
  return {
    queue: 'bull:synthetic-execution-control',
    stalledCount,
    isCurrent: async () => current,
  };
}

for (const row of [code, analysis]) {
  for (const oldLeaseLost of [true, false]) {
    isolated(
      `P2-PR-07 V03 ${row.id} resumed sender is fenced after takeover, lost lease=${oldLeaseLost}`,
      async (f) => {
        const thread = crypto.randomUUID();
        const active = await running(f, row, thread);
        const next = await f.submit(
          code,
          crypto.randomUUID(),
          row === analysis,
          thread,
        );
        const control = await cancel(f, active.jobId);
        const replacement = cancellationTransport(
          f,
          active,
          row,
          async () => {},
        );
        let transferred = false;
        let second = '';
        const original = cancellationTransport(
          f,
          active,
          row,
          async (stage) => {
            if (stage !== 'final-read') return;
            transferred = true;
            second = (
              await processExecutionControl(control, {
                ...replacement.deps,
                controlLease: controlLease(1),
              })
            ).status;
          },
        );
        const first = await processExecutionControl(control, {
          ...original.deps,
          controlLease: {
            ...controlLease(0),
            isCurrent: async () => !(transferred && oldLeaseLost),
          },
        });
        expect([first.status, second]).toEqual(['skipped', 'retry']);
        expect(original.operations).toEqual(cancellationReads);
        expect(replacement.operations).toEqual([
          ...cancellationReads,
          'cancel',
        ]);
        expect(original.posts).toHaveLength(0);
        expect(replacement.posts).toEqual([
          { job: 'RUNNING', intent: 'DISPATCHED' },
        ]);
        expect(await cancellationRecord(active.executionId)).toEqual({
          status: 'DISPATCHED',
          attemptCount: 1,
          dispatchPhase: 'ACKNOWLEDGED',
          dispatchStallCount: 1,
        });
        await claimed(f, active.jobId, row);
        active.run.cancelled = true;
        const resumed = { ...f.deps, controlLease: controlLease(1) };
        expect((await processExecutionControl(control, resumed)).status).toBe(
          'completed',
        );
        const job = await f.stored(active.jobId);
        expect([
          job.status,
          job.attempts[0]?.status,
          job.attempts[0]?.execution?.status,
        ]).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED']);
        expect(
          job.attempts[0]?.execution?.callbackClaim?.usedAt,
        ).toBeInstanceOf(Date);
        expect((await cancellationRecord(active.executionId)).status).toBe(
          'COMPLETED',
        );
        const releases = await db.outboxEvent.findMany({
          where: { jobId: job.id, kind: 'EXECUTION_CONVERSATION_RELEASE' },
          select: { id: true },
        });
        expect(releases).toHaveLength(1);
        const release = { outboxEventId: releases[0]!.id };
        await processExecutionControl(release, f.deps);
        expect(await f.owner(job.conversationKey)).toBeNull();
        const successor = await f.dispatch(next);
        expect(successor.status).toBe('dispatched');
        if (!successor.executionId)
          throw new Error('Missing successor execution');
        expect((await processExecutionControl(control, resumed)).status).toBe(
          'skipped',
        );
        await processExecutionControl(release, f.deps);
        expect(await f.owner(job.conversationKey)).toBe(successor.executionId);
        expect(await f.stored(job.id)).toEqual(job);
        expect(replacement.posts).toHaveLength(1);
        expect(
          await db.outboxEvent.count({
            where: { jobId: job.id, kind: 'EXECUTION_CONVERSATION_RELEASE' },
          }),
        ).toBe(1);
      },
    );
  }

  for (const response of ['lost', 503, 202] as const) {
    isolated(
      `P2-PR-07 ${row.id} a new lease cannot repeat a POST after ${response}`,
      async (f) => {
        const active = await running(f, row);
        const control = await cancel(f, active.jobId);
        const probe = cancellationTransport(
          f,
          active,
          row,
          async () => {},
          response,
        );
        await processExecutionControl(control, {
          ...probe.deps,
          controlLease: controlLease(0),
        });
        expect(probe.posts).toHaveLength(1);
        for (const n of [1, 2]) {
          await processExecutionControl(control, {
            ...probe.deps,
            controlLease: controlLease(n),
          });
        }
        expect(probe.posts).toHaveLength(1);
        expect(
          probe.operations.filter((op) => op === 'write-authorization'),
        ).toHaveLength(1);
        expect(await cancellationRecord(active.executionId)).toMatchObject({
          dispatchPhase: response === 202 ? 'ACKNOWLEDGED' : 'SEND_STARTED',
          dispatchStallCount: 0,
        });
        await claimed(f, active.jobId, row);
      },
    );
  }
}

for (const row of [code, analysis]) {
  isolated(
    `P2-PR-07 ${row.id} a legacy DISPATCHED row is never proof of non-delivery`,
    async (f) => {
      const active = await running(f, row);
      const control = await cancel(f, active.jobId);
      const legacy = await db.executionCancellationRequest.update({
        where: { executionId: active.executionId },
        data: { status: 'DISPATCHED' },
        select: { id: true },
      });
      expect(
        await recordExecutionCancellationAttempt(db, {
          cancellationRequestId: legacy.id,
          executionId: active.executionId,
          status: 'REQUESTED',
        }),
      ).toBe(false);
      const probe = cancellationTransport(f, active, row, async () => {});
      expect(
        (
          await processExecutionControl(control, {
            ...probe.deps,
            controlLease: controlLease(1),
          })
        ).status,
      ).toBe('retry');
      expect(probe.operations).toEqual(['bound']);
      expect(probe.posts).toHaveLength(0);
      expect(await cancellationRecord(active.executionId)).toEqual({
        status: 'DISPATCHED',
        attemptCount: 1,
        dispatchPhase: null,
        dispatchStallCount: null,
      });
      await claimed(f, active.jobId, row);
    },
  );

  isolated(
    `P2-PR-07 ${row.id} no transfer to an expired lease, another queue or a different binding`,
    async (f) => {
      const active = await running(f, row);
      const control = await cancel(f, active.jobId);
      let current = true;
      const probe = cancellationTransport(f, active, row, async (stage) => {
        if (stage === 'final-read') current = false;
      });
      expect(
        (
          await processExecutionControl(control, {
            ...probe.deps,
            controlLease: {
              ...controlLease(0),
              isCurrent: async () => current,
            },
          })
        ).status,
      ).toBe('skipped');
      expect(probe.operations).toEqual(cancellationReads);
      expect(probe.posts).toHaveLength(0);
      const replacement = cancellationTransport(f, active, row, async () => {});
      for (const lease of [
        controlLease(0),
        { ...controlLease(1), queue: 'bull:other-control' },
        controlLease(1, false),
      ]) {
        await processExecutionControl(control, {
          ...replacement.deps,
          controlLease: lease,
        });
      }
      // The new local and remote attempts agree with one another, but
      // neither is the one for which the original write was reserved.
      await db.execution.update({
        where: { id: active.executionId },
        data: { externalRunAttempt: 2 },
      });
      replacement.rerun();
      await processExecutionControl(control, {
        ...replacement.deps,
        controlLease: controlLease(1),
      });
      expect(replacement.posts).toHaveLength(0);
      // Only a live reader on the original queue and binding may observe.
      expect(replacement.operations).toEqual(['bound']);
      expect(await cancellationRecord(active.executionId)).toMatchObject({
        status: 'DISPATCHED',
        attemptCount: 1,
        dispatchPhase: 'RESERVED',
        dispatchStallCount: 0,
      });
      await claimed(f, active.jobId, row);
    },
  );

  isolated(
    `P2-PR-07 ${row.id} receipt pending during takeover permits only reads`,
    async (f) => {
      const active = await running(f, row);
      const control = await cancel(f, active.jobId);
      const replacement = cancellationTransport(f, active, row, async () => {});
      let atSend: Awaited<ReturnType<typeof cancellationRecord>> | undefined;
      const original = cancellationTransport(
        f,
        active,
        row,
        async () => {},
        202,
        async () => {
          atSend = await cancellationRecord(active.executionId);
          await processExecutionControl(control, {
            ...replacement.deps,
            controlLease: controlLease(1),
          });
        },
      );
      await processExecutionControl(control, {
        ...original.deps,
        controlLease: controlLease(0),
      });
      expect(atSend).toMatchObject({
        status: 'DISPATCHED',
        dispatchPhase: 'SEND_STARTED',
      });
      expect(original.posts).toHaveLength(1);
      expect(replacement.operations).toEqual(['bound']);
      expect(replacement.posts).toHaveLength(0);
      expect(await cancellationRecord(active.executionId)).toEqual({
        status: 'DISPATCHED',
        attemptCount: 2,
        dispatchPhase: 'ACKNOWLEDGED',
        dispatchStallCount: 0,
      });
      await claimed(f, active.jobId, row);
    },
  );
}

isolated(
  'P2-PR-07 read-only reentry cannot exhaust an active reservation before its first send',
  async (f) => {
    const active = await running(f, code);
    const control = await cancel(f, active.jobId);
    const readers: string[] = [];
    const probe = cancellationTransport(f, active, code, async (stage) => {
      if (stage !== 'final-read') return;
      for (let i = 0; i < 6; i++) {
        readers.push(
          (await processExecutionControl(control, probe.deps)).status,
        );
      }
    });
    const result = await processExecutionControl(control, probe.deps);
    expect(readers).toEqual([
      'retry',
      'retry',
      'retry',
      'retry',
      'skipped',
      'skipped',
    ]);
    expect(probe.posts).toHaveLength(1);
    expect(result.status).toBe('failed');
    expect(await cancellationRecord(active.executionId)).toMatchObject({
      status: 'FAILED',
      attemptCount: 5,
      dispatchPhase: 'ACKNOWLEDGED',
    });
    expect(
      await db.auditEvent.count({
        where: {
          jobId: active.jobId,
          action: 'execution_cancellation_reconciliation_exhausted',
        },
      }),
    ).toBe(1);
    await claimed(f, active.jobId, code);
  },
);

for (const row of [code, analysis]) {
  for (const failure of ['denied', 'rerun', 'stale-denial'] as const) {
    isolated(
      `P2-PR-07 V03 ${row.id} enforces write and ownership checks after takeover: ${failure}`,
      async (f) => {
        const active = await running(f, row);
        const control = await cancel(f, active.jobId);
        const replacement = cancellationTransport(
          f,
          active,
          row,
          async (stage) => {
            if (stage === 'write-authorization' && failure === 'denied')
              replacement.denyWrite();
            if (stage === 'final-read' && failure === 'rerun')
              replacement.rerun();
          },
        );
        let second = '';
        const original = cancellationTransport(
          f,
          active,
          row,
          async (stage) => {
            if (stage !== 'write-authorization') return;
            second = (
              await processExecutionControl(control, {
                ...replacement.deps,
                controlLease: controlLease(1),
              })
            ).status;
            // Even when the old consumer believes its lease is still current,
            // a delayed rejection must not fail the replacement's request.
            if (failure === 'stale-denial') original.denyWrite();
          },
        );
        const first = await processExecutionControl(control, {
          ...original.deps,
          controlLease: controlLease(0),
        });
        const sent = failure === 'stale-denial';
        expect([first.status, second]).toEqual([
          'skipped',
          sent ? 'retry' : 'failed',
        ]);
        expect(original.posts).toHaveLength(0);
        expect(replacement.operations).toEqual(
          failure === 'denied'
            ? cancellationReads.slice(0, 3)
            : sent
              ? [...cancellationReads, 'cancel']
              : cancellationReads,
        );
        expect(await cancellationRecord(active.executionId)).toEqual({
          status: sent ? 'DISPATCHED' : 'FAILED',
          attemptCount: 1,
          dispatchPhase: sent ? 'ACKNOWLEDGED' : 'ABORTED',
          dispatchStallCount: 1,
        });
        await processExecutionControl(control, {
          ...replacement.deps,
          controlLease: controlLease(2),
        });
        expect(replacement.posts).toHaveLength(sent ? 1 : 0);
        await claimed(f, active.jobId, row);
      },
    );
  }
}

isolated(
  'P2-PR-07 exhaustion while a POST is in flight is committed and audited only once',
  async (f) => {
    const active = await running(f, code);
    const control = await cancel(f, active.jobId);
    const reader = cancellationTransport(f, active, code, async () => {});
    const results: string[] = [];
    const sender = cancellationTransport(
      f,
      active,
      code,
      async () => {},
      202,
      async () => {
        for (let i = 0; i < 6; i++) {
          results.push(
            (
              await processExecutionControl(control, {
                ...reader.deps,
                controlLease: controlLease(1),
              })
            ).status,
          );
        }
      },
    );
    const first = await processExecutionControl(control, {
      ...sender.deps,
      controlLease: controlLease(0),
    });
    expect(first.status).toBe('skipped');
    expect(results).toEqual([
      'retry',
      'retry',
      'retry',
      'retry',
      'failed',
      'skipped',
    ]);
    expect(sender.posts).toHaveLength(1);
    expect(reader.posts).toHaveLength(0);
    expect(await cancellationRecord(active.executionId)).toEqual({
      status: 'FAILED',
      attemptCount: 5,
      dispatchPhase: 'SEND_STARTED',
      dispatchStallCount: 0,
    });
    expect(
      await db.auditEvent.count({
        where: {
          jobId: active.jobId,
          action: 'execution_cancellation_reconciliation_exhausted',
        },
      }),
    ).toBe(1);
    await claimed(f, active.jobId, code);
  },
);

for (const row of [code, analysis]) {
  isolated(
    `P2-PR-07 ${row.id} a committed send boundary is final even without a receipt or POST`,
    async (f) => {
      const active = await running(f, row);
      const control = await cancel(f, active.jobId);
      const original = await getExecutionCancellationControl(
        f.prisma,
        control.outboxEventId,
      );
      if (!original) throw new Error('Missing original cancellation');
      const lease = controlLease(0);
      const reserved = await claimExecutionCancellationDispatch(
        f.prisma,
        original,
        new Date(),
        lease,
      );
      if (!reserved) throw new Error('Missing cancellation reservation');
      expect(
        await confirmExecutionCancellationDispatch(
          f.prisma,
          reserved,
          controlLease(1),
        ),
      ).toBe(false);
      expect(
        await confirmExecutionCancellationDispatch(f.prisma, reserved, lease),
      ).toBe(true);
      expect(
        await confirmExecutionCancellationDispatch(f.prisma, reserved, lease),
      ).toBe(false);
      // Simulate a process exit after commit. There is no transport receipt
      // from which a future worker could infer whether GitHub got the POST.
      const probe = cancellationTransport(f, active, row, async () => {});
      expect(
        (
          await processExecutionControl(control, {
            ...probe.deps,
            controlLease: controlLease(1),
          })
        ).status,
      ).toBe('retry');
      expect(probe.operations).toEqual(['bound']);
      expect(probe.posts).toHaveLength(0);
      expect(await cancellationRecord(active.executionId)).toEqual({
        status: 'DISPATCHED',
        attemptCount: 1,
        dispatchPhase: 'SEND_STARTED',
        dispatchStallCount: 0,
      });
      await claimed(f, active.jobId, row);
    },
  );
}

isolated(
  'P2-PR-07 the migration rejects partial or inconsistent reservation evidence',
  async (f) => {
    const active = await running(f, code);
    await cancel(f, active.jobId);
    const where = { executionId: active.executionId };
    const before = await db.executionCancellationRequest.findUniqueOrThrow({
      where,
      select: {
        status: true,
        dispatchPhase: true,
        dispatchBindingHash: true,
        dispatchStallCount: true,
      },
    });
    expect(before).toEqual({
      status: 'REQUESTED',
      dispatchPhase: null,
      dispatchBindingHash: null,
      dispatchStallCount: null,
    });
    const proof = {
      dispatchPhase: 'RESERVED',
      dispatchBindingHash: 'a'.repeat(64),
    } as const;
    for (const data of [
      proof,
      { status: 'DISPATCHED', dispatchPhase: 'RESERVED' },
      { status: 'DISPATCHED', dispatchStallCount: 0 },
      { status: 'DISPATCHED', ...proof, dispatchBindingHash: 'invalid' },
      { status: 'DISPATCHED', ...proof, dispatchStallCount: -1 },
    ] as const) {
      let rejectedByCheck = false;
      try {
        await db.executionCancellationRequest.update({ where, data });
      } catch (error) {
        rejectedByCheck =
          error instanceof Error &&
          error.message.includes(
            'ExecutionCancellationRequest_dispatch_proof_check',
          );
      }
      expect(rejectedByCheck).toBe(true);
    }
    expect(
      await db.executionCancellationRequest.findUniqueOrThrow({
        where,
        select: {
          status: true,
          dispatchPhase: true,
          dispatchBindingHash: true,
          dispatchStallCount: true,
        },
      }),
    ).toEqual(before);
    await claimed(f, active.jobId, code);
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
