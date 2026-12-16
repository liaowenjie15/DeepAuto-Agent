import {
  codexFeishuRunAttempt,
  codexSmokeRepositoryId,
} from '@deepauto/contracts';
import {
  type ExecutionRunIdentity,
  runWorkflowScope,
} from './execution-service';
import type { Prisma, PrismaClient } from './generated/prisma/client';

type OfficeClient = Pick<
  Prisma.TransactionClient,
  'execution' | 'workspaceMember' | 'workspaceRepository'
>;

export async function getActiveLarkOfficeExecution(
  prisma: OfficeClient,
  input: {
    executionId: string;
    attemptId?: string;
    run: ExecutionRunIdentity;
    now?: Date;
  },
) {
  const { run } = input;
  const scope = run.feishu;
  if (!scope?.office || run.externalRunAttempt !== codexFeishuRunAttempt)
    return null;
  const execution = await prisma.execution.findFirst({
    where: {
      id: input.executionId,
      attemptId: input.attemptId,
      AND: [runWorkflowScope(run)],
      externalRunId: run.externalRunId,
      externalRunAttempt: run.externalRunAttempt,
      bootstrapUsedAt: { not: null },
      status: 'RUNNING',
      callbackClaim: {
        usedAt: null,
        expiresAt: { gt: input.now ?? new Date() },
      },
      attempt: {
        status: 'RUNNING',
        job: { status: 'RUNNING', cancelledAt: null },
      },
    },
    select: {
      id: true,
      attemptId: true,
      attempt: {
        select: {
          job: {
            select: {
              invocation: {
                select: {
                  id: true,
                  workspaceId: true,
                  actorId: true,
                  instruction: true,
                  conversationKey: true,
                  larkMessage: {
                    select: {
                      appId: true,
                      tenantKey: true,
                      chatId: true,
                      chatType: true,
                      messageId: true,
                      senderOpenId: true,
                      contextSource: true,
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
  const invocation = execution?.attempt.job.invocation;
  const message = invocation?.larkMessage;
  if (!execution || !invocation || !message) return null;
  const [member, repository] = await Promise.all([
    prisma.workspaceMember.findFirst({
      where: {
        id: invocation.actorId,
        workspaceId: scope.workspaceId,
        larkOpenId: message.senderOpenId,
        active: true,
      },
      select: { role: true },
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
  if (!member || !repository || invocation.workspaceId !== scope.workspaceId)
    return null;
  return {
    executionId: execution.id,
    attemptId: execution.attemptId,
    invocationId: invocation.id,
    workspaceId: invocation.workspaceId,
    actorId: invocation.actorId,
    instruction: invocation.instruction,
    conversationKey: invocation.conversationKey,
    ...message,
    canWrite: member.role === 'OPERATOR' || member.role === 'ADMIN',
  };
}

export type LarkOfficeExecution = NonNullable<
  Awaited<ReturnType<typeof getActiveLarkOfficeExecution>>
>;

export function auditLarkOfficeRead(
  prisma: PrismaClient,
  execution: LarkOfficeExecution,
  identity: 'user' | 'bot',
  phase: 'authorized' | 'returned',
) {
  return prisma.auditEvent.create({
    data: {
      workspaceId: execution.workspaceId,
      actorId: execution.actorId,
      action: `lark.office_read_${phase}`,
      metadata: {
        invocationId: execution.invocationId,
        executionId: execution.executionId,
        identity,
      },
    },
    select: { id: true },
  });
}
