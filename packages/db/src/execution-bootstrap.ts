import {
  codexFeishuPilotTextSchema,
  codexFeishuRunAttempt,
  codexSmokeInstruction,
  codexSmokeReferenceFromSourceEvent,
  codexSmokeRepositoryId,
} from '@deepauto/contracts';
import {
  type ExecutionRunIdentity,
  type FeishuExecutionScope,
  executionWorkflowScope,
  runWorkflowScope,
} from './execution-scope';
import {
  AttemptStatus,
  JobStatus,
  type Prisma,
  type PrismaClient,
} from './generated/prisma/client';
import type { LarkTokenCipher } from './lark-token-cipher';

export type ExecutionBootstrap = {
  executionId: string;
  attemptId: string;
  instruction: string;
  smokeReference?: string;
  planBase?: { ref: string; sha: string };
  commentDelivery?: true;
  pullRequestTarget?: {
    number: number;
    headRef: string;
    headSha: string;
    repositoryId: string;
  };
};

export async function canAccessFeishuExecution(
  prisma: Pick<
    Prisma.TransactionClient,
    'workspaceMember' | 'workspaceRepository'
  >,
  scope: FeishuExecutionScope,
  invocation: { actorId: string; larkMessage: { senderOpenId: string } | null },
): Promise<boolean> {
  if (!invocation.larkMessage) return false;
  const [member, repository] = await Promise.all([
    prisma.workspaceMember.findFirst({
      where: {
        id: invocation.actorId,
        workspaceId: scope.workspaceId,
        larkOpenId: invocation.larkMessage.senderOpenId,
        active: true,
      },
      select: { id: true },
    }),
    prisma.workspaceRepository.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        providerRepositoryId: codexSmokeRepositoryId,
        enabled: true,
      },
      select: { id: true },
    }),
  ]);
  return Boolean(member && repository);
}

export async function getActiveExecutionBootstrap(
  prisma: PrismaClient,
  executionId: string,
  now = new Date(),
  cipher?: LarkTokenCipher,
  run?: ExecutionRunIdentity,
  codeRepositoryId?: string,
  commentTrust?: { workspaceId?: string; appId: string; tenantKey: string },
): Promise<ExecutionBootstrap | null> {
  if (run?.feishu && run.externalRunAttempt !== codexFeishuRunAttempt)
    return null;
  const execution = await prisma.execution.findFirst({
    where: {
      id: executionId,
      AND: [
        !run && codeRepositoryId !== undefined
          ? executionWorkflowScope({ codeRepositoryId })
          : runWorkflowScope(run),
      ],
      status: 'RUNNING',
      externalRunId: run?.externalRunId,
      externalRunAttempt: run?.externalRunAttempt,
      bootstrapUsedAt: run?.feishu ? { not: null } : undefined,
      callbackClaim: { usedAt: null, expiresAt: { gt: now } },
      cancellationRequest: { is: null },
      attempt: {
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
    },
    select: {
      id: true,
      attemptId: true,
      attempt: {
        select: {
          job: {
            select: {
              id: true,
              invocation: {
                select: {
                  instruction: true,
                  id: true,
                  repositoryId: true,
                  larkDocComment: {
                    select: {
                      workspaceId: true,
                      appId: true,
                      tenantKey: true,
                      senderOpenId: true,
                      confirmationId: true,
                      repositoryId: true,
                      repository: true,
                      headSha: true,
                      headRef: true,
                      pullRequestNumber: true,
                      authorization: {
                        select: {
                          source: true,
                          githubUserId: true,
                          githubIdentityBindingId: true,
                          bindingVersion: true,
                          workspaceId: true,
                          actorId: true,
                          repositoryId: true,
                          repository: true,
                        },
                      },
                    },
                  },
                  workspaceId: true,
                  sourceEventId: true,
                  actorId: true,
                  larkMessage: { select: { senderOpenId: true } },
                },
              },
              planConfirmation: {
                select: {
                  executionInstructionEncrypted: true,
                  confirmationInvocationId: true,
                  actorId: true,
                  plan: {
                    select: {
                      baseRef: true,
                      baseSha: true,
                      sourceInvocationId: true,
                      repositoryId: true,
                      repository: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!execution) return null;
  const job = execution.attempt.job;
  if (run?.feishu) {
    const text = codexFeishuPilotTextSchema.safeParse(
      job.invocation.instruction,
    );
    if (
      !text.success ||
      !(await canAccessFeishuExecution(prisma, run.feishu, job.invocation))
    )
      return null;
    return {
      executionId: execution.id,
      attemptId: execution.attemptId,
      instruction: text.data,
    };
  }
  if (run?.smokeWorkspaceId !== undefined) {
    const smokeReference = codexSmokeReferenceFromSourceEvent(
      run.smokeWorkspaceId,
      job.invocation.sourceEventId,
    );
    if (!smokeReference) return null;
    return {
      executionId: execution.id,
      attemptId: execution.attemptId,
      instruction: codexSmokeInstruction(smokeReference),
      smokeReference,
    };
  }
  const doc = job.invocation.larkDocComment;
  let pullRequestTarget: ExecutionBootstrap['pullRequestTarget'];
  if (doc) {
    const grant = doc.authorization;
    const confirmation = job.planConfirmation;
    const repoId = run?.codeRepositoryId ?? codeRepositoryId;
    if (
      !commentTrust?.workspaceId ||
      !repoId ||
      !grant ||
      grant.source !== 'FEISHU_OAUTH' ||
      !confirmation ||
      !grant.githubIdentityBindingId ||
      !grant.bindingVersion ||
      commentTrust.workspaceId !== doc.workspaceId ||
      commentTrust.appId !== doc.appId ||
      commentTrust.tenantKey !== doc.tenantKey ||
      doc.workspaceId !== job.invocation.workspaceId ||
      doc.repositoryId !== repoId ||
      job.invocation.repositoryId !== repoId ||
      doc.confirmationId !== confirmation.confirmationInvocationId ||
      confirmation.actorId !== job.invocation.actorId ||
      confirmation.plan.sourceInvocationId !== job.invocation.id ||
      confirmation.plan.repositoryId !== repoId ||
      confirmation.plan.repository !== doc.repository ||
      grant.workspaceId !== doc.workspaceId ||
      grant.actorId !== job.invocation.actorId ||
      grant.repositoryId !== repoId ||
      grant.repository !== doc.repository ||
      !(await prisma.workspaceMember.findFirst({
        where: {
          id: grant.actorId,
          workspaceId: grant.workspaceId,
          active: true,
          larkOpenId: doc.senderOpenId,
          githubUserId: grant.githubUserId,
          role: { in: ['OPERATOR', 'ADMIN'] },
          githubIdentityBinding: {
            is: {
              id: grant.githubIdentityBindingId,
              version: grant.bindingVersion,
              githubUserId: grant.githubUserId,
              invalidatedAt: null,
            },
          },
          workspace: {
            repositories: {
              some: {
                providerRepositoryId: repoId,
                enabled: true,
                OR: [
                  { repositoryFullName: null },
                  { repositoryFullName: grant.repository },
                ],
              },
            },
          },
        },
        select: { id: true },
      }))
    )
      return null;
    if (doc.pullRequestNumber !== null) {
      if (
        !doc.headRef ||
        doc.headRef === 'main' ||
        !doc.headSha ||
        !/^[a-f0-9]{40}$/.test(doc.headSha)
      )
        return null;
      pullRequestTarget = {
        number: doc.pullRequestNumber,
        headRef: doc.headRef,
        headSha: doc.headSha,
        repositoryId: repoId,
      };
    } else if (doc.headRef || doc.headSha) return null;
  }

  let instruction = job.invocation.instruction;
  if (job.planConfirmation) {
    if (!cipher) return null;
    instruction = cipher.decrypt(
      job.planConfirmation.executionInstructionEncrypted,
      `plan-execution:${job.invocation.workspaceId}:${job.id}`,
    );
  }
  return {
    executionId: execution.id,
    attemptId: execution.attemptId,
    ...(doc ? { commentDelivery: true as const } : {}),
    ...(pullRequestTarget ? { pullRequestTarget } : {}),
    instruction,
    ...(job.planConfirmation
      ? {
          planBase: {
            ref: job.planConfirmation.plan.baseRef,
            sha: job.planConfirmation.plan.baseSha,
          },
        }
      : {}),
  };
}
