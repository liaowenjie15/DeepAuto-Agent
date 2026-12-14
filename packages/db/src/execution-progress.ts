import {
  type ExecutionProgressRequest,
  executionProgressRequestSchema,
} from '@deepauto/contracts';
import { codeExecutionCapabilityWhere } from './execution-service';
import type { PrismaClient } from './generated/prisma/client';

export async function acceptExecutionProgress(
  prisma: PrismaClient,
  input: {
    executionId: string;
    externalRunId: bigint;
    externalRunAttempt: number;
    repositoryId: string;
    analysis?: true;
    request: ExecutionProgressRequest;
    now?: Date;
  },
): Promise<'accepted' | 'duplicate' | 'rejected'> {
  const request = executionProgressRequestSchema.safeParse(input.request);
  if (!request.success) return 'rejected';
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    // Serialize with terminal callback and other phase writers on the execution row.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Execution"
      WHERE "id" = ${input.executionId} AND "externalRunId" = ${input.externalRunId}
        AND "externalRunAttempt" = ${input.externalRunAttempt}
      FOR UPDATE
    `;
    if (!locked.length) return 'rejected';
    const execution = await tx.execution.findFirst({
      where: {
        id: input.executionId,
        ...(input.analysis
          ? { capabilityId: 'repository.analyze.v1' }
          : codeExecutionCapabilityWhere),
        attemptId: request.data.attemptId,
        status: 'RUNNING',
        externalRunId: input.externalRunId,
        externalRunAttempt: input.externalRunAttempt,
        callbackClaim: { is: { usedAt: null, expiresAt: { gt: now } } },
        attempt: {
          status: 'RUNNING',
          job: { status: 'RUNNING', currentAttemptNumber: { gt: 0 } },
        },
      },
      select: {
        attempt: {
          select: {
            number: true,
            job: {
              select: {
                currentAttemptNumber: true,
                invocation: {
                  select: { workspaceId: true, repositoryId: true },
                },
              },
            },
          },
        },
      },
    });
    if (
      !execution ||
      execution.attempt.number !== execution.attempt.job.currentAttemptNumber
    )
      return 'rejected';
    const invocation = execution.attempt.job.invocation;
    if (
      invocation.repositoryId !== input.repositoryId ||
      !(await tx.workspaceRepository.findFirst({
        where: {
          workspaceId: invocation.workspaceId,
          providerRepositoryId: input.repositoryId,
          enabled: true,
        },
        select: { id: true },
      }))
    )
      return 'rejected';
    const existing = await tx.executionProgress.findUnique({
      where: {
        executionId_sequence: {
          executionId: input.executionId,
          sequence: request.data.sequence,
        },
      },
      select: { phase: true, attemptId: true },
    });
    if (existing)
      return existing.phase === request.data.phase &&
        existing.attemptId === request.data.attemptId
        ? 'duplicate'
        : 'rejected';
    const latest = await tx.executionProgress.findFirst({
      where: { executionId: input.executionId },
      orderBy: { sequence: 'desc' },
      select: { sequence: true },
    });
    if (latest && latest.sequence >= request.data.sequence) return 'rejected';
    await tx.executionProgress.create({
      data: {
        executionId: input.executionId,
        attemptId: request.data.attemptId,
        sequence: request.data.sequence,
        phase: request.data.phase,
        receivedAt: now,
      },
    });
    return 'accepted';
  });
}
