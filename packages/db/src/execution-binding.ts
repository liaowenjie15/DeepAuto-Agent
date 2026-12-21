import { Prisma } from './generated/prisma/client';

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
              githubAutomationRequest: { select: { id: true } },
              larkMessage: { select: { kind: true } },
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
          githubAutomationRequest: { is: null },
        },
      },
    },
  };
}
