import { type ExecutionStatus, Prisma } from './generated/prisma/client';
import { developmentTargetSelect } from './github-automation';

const storedPolicy = {
  capabilityId: true,
  capabilityPolicyHash: true,
  capabilityPolicy: true,
} as const;

// One projection for progress, reconciliation and cancellation. The router
// never needs the bootstrap material, callback claim, prompt or office result.
export const executionBindingSelect = {
  ...storedPolicy,
  id: true,
  status: true,
  attemptId: true,
  externalRunId: true,
  externalRunAttempt: true,
  attempt: {
    select: {
      id: true,
      jobId: true,
      number: true,
      status: true,
      job: {
        select: {
          ...storedPolicy,
          id: true,
          invocationId: true,
          conversationKey: true,
          currentAttemptNumber: true,
          status: true,
          cancelledAt: true,
          repositoryAnalysis: {
            select: { repositoryId: true, workspaceId: true, actorId: true },
          },
          planConfirmation: {
            select: { confirmationInvocationId: true, actorId: true },
          },
          invocation: {
            select: {
              id: true,
              workspaceId: true,
              actorId: true,
              conversationKey: true,
              repositoryId: true,
              source: true,
              anchor: true,
              githubAutomationRequest: { select: developmentTargetSelect },
              larkMessage: { select: { id: true, kind: true, chatType: true } },
              larkDocComment: {
                select: {
                  workspaceId: true,
                  repositoryId: true,
                  state: true,
                  confirmationId: true,
                  authorizationId: true,
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.ExecutionSelect;

export type ExecutionBinding = Prisma.ExecutionGetPayload<{
  select: typeof executionBindingSelect;
}>;

// The Job transition has already won the race with any accepted callback.
// Only the dedicated analysis callback may publish a report or checkpoint.
export async function recordMissingExecutionResult(
  tx: Prisma.TransactionClient,
  binding: ExecutionBinding,
  status: ExecutionStatus,
  now: Date,
) {
  const { job } = binding.attempt;
  const { workspaceId, actorId, repositoryId } = job.invocation;
  if (binding.capabilityId === 'repository.analyze.v1') {
    if (!repositoryId) throw new Error('INVALID_ANALYSIS_BINDING');
    const open = await tx.repositoryAnalysis.findFirst({
      where: {
        jobId: job.id,
        workspaceId,
        actorId,
        repositoryId,
        supplementPhase: { not: null },
      },
      select: { id: true },
    });
    if (open) {
      // 飞书归属模块初始化时依赖上方的执行字段，延迟加载以避免循环初始化。
      const { settleLarkAnalysisSupplements } = await import(
        './lark-task-supplement'
      );
      await settleLarkAnalysisSupplements(
        tx,
        workspaceId,
        job.invocationId,
        binding.id,
        false,
      );
    }
    const closed = await tx.repositoryAnalysis.updateMany({
      where: {
        jobId: job.id,
        workspaceId,
        actorId,
        repositoryId,
        conversationKey: job.conversationKey,
        finishedAt: null,
        reportEncrypted: null,
        resultStatus: null,
      },
      data: {
        finishedAt: now,
        resultStatus: status === 'CANCELLED' ? null : 'failed',
        ...(open && { supplementPhase: 'CLOSED' }),
      },
    });
    if (closed.count !== 1) throw new Error('INVALID_ANALYSIS_BINDING');
  }
  await tx.auditEvent.create({
    data: {
      workspaceId,
      actorId,
      jobId: job.id,
      attemptId: binding.attemptId,
      action: 'execution.closed_without_callback',
      metadata: { status, runAttempt: binding.externalRunAttempt },
    },
  });
}

// Apply a provider observation only to the exact binding we looked up.
// This predicate is evaluated again in the settlement transaction.
export function observedExecutionWhere(
  binding: ExecutionBinding,
): Prisma.ExecutionWhereInput {
  const { attempt } = binding;
  const { job } = attempt;
  const { invocation } = job;
  return {
    id: binding.id,
    attemptId: attempt.id,
    status: 'RUNNING',
    externalRunId: binding.externalRunId,
    externalRunAttempt: binding.externalRunAttempt,
    capabilityId: binding.capabilityId,
    capabilityPolicyHash: binding.capabilityPolicyHash,
    capabilityPolicy: { equals: binding.capabilityPolicy ?? Prisma.DbNull },
    attempt: {
      number: attempt.number,
      status: 'RUNNING',
      jobId: job.id,
      job: {
        currentAttemptNumber: attempt.number,
        status: 'RUNNING',
        cancelledAt: null,
        invocationId: invocation.id,
        conversationKey: job.conversationKey,
        capabilityId: job.capabilityId,
        capabilityPolicyHash: job.capabilityPolicyHash,
        capabilityPolicy: { equals: job.capabilityPolicy ?? Prisma.DbNull },
        repositoryAnalysis: { is: job.repositoryAnalysis },
        planConfirmation: { is: job.planConfirmation },
        invocation: {
          workspaceId: invocation.workspaceId,
          actorId: invocation.actorId,
          source: invocation.source,
          repositoryId: invocation.repositoryId,
          anchor: invocation.anchor,
          conversationKey: invocation.conversationKey,
          larkMessage: { is: invocation.larkMessage },
          larkDocComment: { is: invocation.larkDocComment },
          githubAutomationRequest: { is: invocation.githubAutomationRequest },
        },
      },
    },
  };
}
