import { config as loadEnvironmentFile } from 'dotenv';
import {
  codexSmokeCapabilityId,
  codexSmokeReferenceFromSourceEvent,
  codexSmokeReferenceSchema,
  codexSmokeRepository,
  codexSmokeRepositoryId,
  codexSmokeSourceEventId,
} from '../packages/contracts/src/index';
import {
  createPrismaClient,
  enqueueCodexSmoke,
} from '../packages/db/src/index';

async function main() {
  const [command, value, ...extra] = process.argv.slice(2);
  if (
    extra.length ||
    !value ||
    !['submit', 'lookup', 'status'].includes(command ?? '') ||
    (command !== 'status' &&
      !codexSmokeReferenceSchema.safeParse(value).success)
  ) {
    console.error(
      'Usage: bun run codex:smoke submit|lookup <reference> or status <execution-id>',
    );
    process.exitCode = 1;
    return;
  }

  loadEnvironmentFile({
    path: process.env.DEEPAUTO_ENV_FILE ?? '.env.local',
    quiet: true,
    override: false,
  });
  const databaseUrl = process.env.DATABASE_URL;
  const workspaceId = process.env.DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID?.trim();
  if (!databaseUrl || !workspaceId) {
    throw new Error('Missing local Codex smoke configuration');
  }
  const prisma = createPrismaClient(databaseUrl);
  try {
    const submitted =
      command === 'submit'
        ? await enqueueCodexSmoke(prisma, workspaceId, value)
        : undefined;
    const executionScope = {
      capabilityId: codexSmokeCapabilityId,
      attempt: {
        job: {
          capabilityId: codexSmokeCapabilityId,
          invocation: {
            source: 'INTERNAL' as const,
            workspaceId,
            repositoryId: codexSmokeRepositoryId,
          },
        },
      },
    };
    const executionSelect = {
      id: true,
      status: true,
      answerText: true,
      reason: true,
      externalRunId: true,
      externalRunAttempt: true,
      finishedAt: true,
      attempt: {
        select: {
          id: true,
          status: true,
          job: {
            select: {
              id: true,
              status: true,
              invocation: { select: { sourceEventId: true } },
            },
          },
        },
      },
    } as const;
    const job =
      command === 'status'
        ? undefined
        : await prisma.job.findFirst({
            where: {
              ...executionScope.attempt.job,
              invocation: {
                ...executionScope.attempt.job.invocation,
                sourceEventId: codexSmokeSourceEventId(workspaceId, value),
              },
            },
            select: { id: true, status: true },
          });
    const execution =
      command === 'status'
        ? await prisma.execution.findFirst({
            where: { ...executionScope, id: value },
            select: executionSelect,
          })
        : job &&
          (await prisma.execution.findFirst({
            where: {
              ...executionScope,
              attempt: { ...executionScope.attempt, jobId: job.id },
            },
            orderBy: { createdAt: 'desc' },
            select: executionSelect,
          }));
    if (!job && !execution) {
      console.error(
        'Codex smoke task was not found in the configured workspace',
      );
      process.exitCode = 1;
      return;
    }
    const githubRunId = execution?.externalRunId?.toString() ?? null;
    console.log(
      JSON.stringify({
        created: submitted?.created,
        reference: execution
          ? codexSmokeReferenceFromSourceEvent(
              workspaceId,
              execution.attempt.job.invocation.sourceEventId,
            )
          : value,
        jobId: execution?.attempt.job.id ?? job?.id,
        jobStatus: execution?.attempt.job.status ?? job?.status,
        attemptId: execution?.attempt.id ?? null,
        attemptStatus: execution?.attempt.status ?? null,
        executionId: execution?.id ?? null,
        executionStatus: execution?.status ?? null,
        githubRunId,
        githubRunAttempt: execution?.externalRunAttempt ?? null,
        githubRunUrl: githubRunId
          ? `https://github.com/${codexSmokeRepository}/actions/runs/${githubRunId}`
          : null,
        answerText: execution?.answerText ?? null,
        reason: execution?.reason ?? null,
        finishedAt: execution?.finishedAt ?? null,
      }),
    );
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch(() => {
  console.error('Codex smoke command failed');
  process.exitCode = 1;
});
