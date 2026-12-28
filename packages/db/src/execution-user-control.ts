import {
  type ExecutionCancellationRequestStatus,
  type ExecutionStatus,
  JobStatus,
  MemberRole,
  type Prisma,
  type PrismaClient,
} from './generated/prisma/client';
import { admittedDevelopmentMessage } from './github-automation';
import {
  requestJobCancellation,
  requestJobCancellationInTransaction,
} from './job-lifecycle';

export const managedLarkTasks = {
  kind: {
    in: [
      'CHAT',
      'CONVERSATION',
      'PLAN_EXECUTION',
      'GITHUB_AUTOMATION',
      'REPOSITORY_ANALYSIS',
      'ATTACHMENT',
      'ARTIFACT_CONTROL',
    ],
  },
  AND: [admittedDevelopmentMessage],
} satisfies Prisma.LarkMessageWhereInput;

export type ExecutionControlCommand = 'status' | 'cancel';
export type ExecutionControlScope = 'self' | 'workspace';

export type ExecutionControlInput = {
  workspaceId: string;
  actorId: string;
  memberRole: MemberRole;
  conversationKey: string;
  command: ExecutionControlCommand;
  scope: ExecutionControlScope;
  now?: Date;
};

export type ExecutionControlResult = {
  outcome:
    | 'active'
    | 'cancelled'
    | 'requested'
    | 'already_requested'
    | 'not_cancellable'
    | 'no_active_job'
    | 'unauthorized';
  jobStatus?: JobStatus;
  executionStatus?: ExecutionStatus;
  cancellationStatus?: ExecutionCancellationRequestStatus;
};

function isWorkspaceControlAllowed(role: MemberRole): boolean {
  return role === MemberRole.OPERATOR || role === MemberRole.ADMIN;
}

// Explicit targets still pass through scope and current-generation checks.
// This API is only composed inside the persisted Feishu command transaction.
export async function cancelConversationExecutionTarget(
  transaction: Prisma.TransactionClient,
  input: Omit<ExecutionControlInput, 'command'> & {
    appId: string;
    tenantKey: string;
    jobId: string;
    expectedAttemptNumber: number;
    expectedStatus: JobStatus;
  },
) {
  if (
    input.scope === 'workspace' &&
    !isWorkspaceControlAllowed(input.memberRole)
  ) {
    return { accepted: false, state: 'not_cancellable' as const };
  }
  const target = await transaction.job.findFirst({
    where: {
      id: input.jobId,
      conversationKey: input.conversationKey,
      currentAttemptNumber: input.expectedAttemptNumber,
      status: input.expectedStatus,
      invocation: {
        source: 'FEISHU',
        workspaceId: input.workspaceId,
        conversationKey: input.conversationKey,
        ...(input.scope === 'self' ? { actorId: input.actorId } : {}),
        larkMessage: {
          appId: input.appId,
          tenantKey: input.tenantKey,
          ...managedLarkTasks,
        },
      },
    },
    select: {
      id: true,
      status: true,
      attempts: {
        where: { number: input.expectedAttemptNumber },
        select: { execution: { select: { id: true } } },
      },
    },
  });
  if (!target) return { accepted: false, state: 'not_cancellable' as const };
  // startExecution does not lock the Job row while creating an Execution.
  // During that preparation window, decline rather than report a local cancel
  // which could race a newly created remote execution.
  if (target.status === 'RUNNING' && !target.attempts[0]?.execution) {
    return { accepted: false, state: 'not_cancellable' as const };
  }
  return requestJobCancellationInTransaction(transaction, {
    jobId: target.id,
    requestedByActorId: input.actorId,
    expectedAttemptNumber: input.expectedAttemptNumber,
    expectedStatus: input.expectedStatus,
    now: input.now,
  });
}

export async function controlConversationExecution(
  prisma: PrismaClient,
  input: ExecutionControlInput,
): Promise<ExecutionControlResult> {
  if (
    input.scope === 'workspace' &&
    !isWorkspaceControlAllowed(input.memberRole)
  ) {
    await prisma.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        action: `execution_control.${input.command}`,
        metadata: {
          outcome: 'unauthorized',
          scope: input.scope,
          conversationKey: input.conversationKey,
        },
      },
    });
    return { outcome: 'unauthorized' };
  }

  const job = await prisma.job.findFirst({
    where: {
      conversationKey: input.conversationKey,
      status: { in: [JobStatus.QUEUED, JobStatus.RUNNING] },
      invocation: {
        workspaceId: input.workspaceId,
        ...(input.scope === 'self' ? { actorId: input.actorId } : {}),
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      status: true,
      currentAttemptNumber: true,
      attempts: {
        orderBy: { number: 'desc' },
        take: 1,
        select: {
          id: true,
          execution: {
            select: {
              status: true,
              cancellationRequest: { select: { status: true } },
            },
          },
        },
      },
    },
  });

  if (!job) {
    await prisma.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        action: `execution_control.${input.command}`,
        metadata: {
          outcome: 'no_active_job',
          scope: input.scope,
          conversationKey: input.conversationKey,
        },
      },
    });
    return { outcome: 'no_active_job' };
  }

  const attempt = job.attempts[0];
  const current = {
    jobStatus: job.status,
    executionStatus: attempt?.execution?.status,
    cancellationStatus: attempt?.execution?.cancellationRequest?.status,
  };

  if (input.command === 'status') {
    await prisma.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        jobId: job.id,
        attemptId: attempt?.id,
        action: 'execution_control.status',
        metadata: {
          outcome: 'active',
          scope: input.scope,
          conversationKey: input.conversationKey,
          jobStatus: job.status,
          executionStatus: current.executionStatus ?? null,
          cancellationStatus: current.cancellationStatus ?? null,
        },
      },
    });
    return { outcome: 'active', ...current };
  }

  const cancellation = await requestJobCancellation(prisma, {
    jobId: job.id,
    requestedByActorId: input.actorId,
    now: input.now,
  });
  const outcome = cancellation.state;
  await prisma.auditEvent.create({
    data: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      jobId: job.id,
      attemptId: attempt?.id,
      action: 'execution_control.cancel',
      metadata: {
        outcome,
        scope: input.scope,
        conversationKey: input.conversationKey,
        jobStatus: job.status,
        executionStatus: current.executionStatus ?? null,
      },
    },
  });
  return { outcome, ...current };
}
