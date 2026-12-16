import { createHash } from 'node:crypto';
import type { ExecutionRunIdentity } from './execution-service';
import { Prisma, type PrismaClient } from './generated/prisma/client';
import { getActiveLarkOfficeExecution } from './lark-office-execution';
import type { LarkTokenCipher } from './lark-token-cipher';
import { recordLarkOfficeConfirmation } from './lark-write-confirmation';

export const larkBaseCreateAction = 'base.app.create';
export const larkBaseFieldCreateAction = 'base.field.create';
export const larkOfficeDocCreateAction = 'office.doc.create';

type GroupBaseWriteScope = {
  invocationId: string;
  workspaceId: string;
  actorId: string;
  appId: string;
  tenantKey: string;
  group: {
    chatId: string;
    conversationKey: string;
    senderOpenId: string;
  };
};

async function authorizeLarkWrite(
  prisma: Pick<Prisma.TransactionClient, 'invocation' | 'workspaceMember'>,
  input: Omit<GroupBaseWriteScope, 'group'>,
): Promise<boolean> {
  const invocation = await prisma.invocation.findFirst({
    where: {
      id: input.invocationId,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      source: 'FEISHU',
      larkMessage: {
        appId: input.appId,
        tenantKey: input.tenantKey,
        processingState: 'CLAIMED',
      },
    },
    select: { larkMessage: { select: { senderOpenId: true } } },
  });
  if (!invocation?.larkMessage) return false;
  const member = await prisma.workspaceMember.findFirst({
    where: {
      id: input.actorId,
      workspaceId: input.workspaceId,
      larkOpenId: invocation.larkMessage.senderOpenId,
      active: true,
    },
    select: { id: true },
  });
  return Boolean(member);
}

async function checkLarkGroupBaseWrite(
  prisma: Pick<Prisma.TransactionClient, '$queryRaw'>,
  input: GroupBaseWriteScope,
  lock: boolean,
): Promise<boolean> {
  const group = input.group;
  if (!group.chatId || !group.conversationKey || !group.senderOpenId)
    return false;
  const matches = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT message."id"
    FROM "LarkMessage" AS message
    JOIN "Invocation" AS invocation ON invocation."id" = message."invocationId"
    JOIN "WorkspaceMember" AS member
      ON member."id" = invocation."actorId"
      AND member."workspaceId" = invocation."workspaceId"
      AND member."larkOpenId" = message."senderOpenId"
    WHERE invocation."id" = ${input.invocationId}
      AND invocation."workspaceId" = ${input.workspaceId}
      AND invocation."actorId" = ${input.actorId}
      AND invocation."conversationKey" = ${group.conversationKey}
      AND invocation."source" = 'FEISHU'::"InvocationSource"
      AND message."appId" = ${input.appId}
      AND message."tenantKey" = ${input.tenantKey}
      AND message."chatId" = ${group.chatId}
      AND message."chatType" = 'GROUP'::"LarkChatType"
      AND message."senderOpenId" = ${group.senderOpenId}
      AND message."processingState" = 'CLAIMED'::"LarkProcessingState"
      AND member."active" = true
      AND member."role" IN ('OPERATOR', 'ADMIN')
    ${lock ? Prisma.sql`FOR SHARE OF message, member` : Prisma.empty}
  `);
  return matches.length === 1;
}

export function authorizeLarkGroupBaseWrite(
  prisma: PrismaClient,
  input: GroupBaseWriteScope,
): Promise<boolean> {
  return checkLarkGroupBaseWrite(prisma, input, false);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function latestBaseFieldWrite(
  prisma: Pick<Prisma.TransactionClient, 'larkToolOperation'>,
  scope: Pick<GroupBaseWriteScope, 'workspaceId' | 'appId' | 'tenantKey'>,
  targetHash: string,
) {
  return prisma.larkToolOperation.findFirst({
    where: {
      action: larkBaseFieldCreateAction,
      targetHash,
      invocation: {
        workspaceId: scope.workspaceId,
        larkMessage: { appId: scope.appId, tenantKey: scope.tenantKey },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, state: true },
  });
}

// Capture before reading the provider's field list. A competing claim made
// after this checkpoint invalidates that list as evidence a field is absent.
export function getLarkBaseFieldWriteCheckpoint(
  prisma: PrismaClient,
  scope: Pick<GroupBaseWriteScope, 'workspaceId' | 'appId' | 'tenantKey'>,
  target: string,
) {
  return latestBaseFieldWrite(prisma, scope, digest(target));
}

export async function claimLarkToolWrite(
  prisma: PrismaClient,
  input: {
    invocationId: string;
    workspaceId: string;
    actorId: string;
    appId: string;
    tenantKey: string;
    action: string;
    target: string;
    payload: unknown;
    cipher: LarkTokenCipher;
    group?: GroupBaseWriteScope['group'];
    previousFieldWriteId?: string | null;
    office?: {
      executionId: string;
      attemptId: string;
      run: ExecutionRunIdentity;
    };
  },
): Promise<{ operationId: string } | null> {
  const isFieldCreate = input.action === larkBaseFieldCreateAction;
  const isOfficeDocCreate = input.action === larkOfficeDocCreateAction;
  const requiresGroup = input.action === larkBaseCreateAction || isFieldCreate;
  const group = requiresGroup ? input.group : undefined;
  if (
    input.office &&
    input.action !== larkOfficeDocCreateAction &&
    !isFieldCreate
  )
    return null;
  if (input.action === larkOfficeDocCreateAction && !input.office) return null;
  if (requiresGroup && !group && !input.office) return null;
  if (isFieldCreate && input.previousFieldWriteId === undefined) return null;
  const payloadHash = digest(JSON.stringify(input.payload));
  const targetHash = digest(input.target);
  const operationKey = digest(input.invocationId);
  const snapshotEncrypted = input.cipher.encrypt(
    JSON.stringify({
      action: input.action,
      target: input.target,
      payload: input.payload,
      executionId: input.office?.executionId,
      attemptId: input.office?.attemptId,
    }),
    `lark-operation:${input.workspaceId}:${input.invocationId}`,
  );
  try {
    return await prisma.$transaction(
      async (transaction) => {
        const authorized = input.office
          ? await authorizeOfficeWrite(transaction, input.office, input)
          : group
            ? await checkLarkGroupBaseWrite(
                transaction,
                { ...input, group },
                true,
              )
            : await authorizeLarkWrite(transaction, input);
        if (!authorized) return null;
        if (isFieldCreate || isOfficeDocCreate) {
          const lockKey = JSON.stringify([
            input.workspaceId,
            input.appId,
            input.tenantKey,
            input.action,
            targetHash,
          ]);
          await transaction.$queryRaw`
          SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))
        `;
          if (isFieldCreate) {
            const previous = await latestBaseFieldWrite(
              transaction,
              input,
              targetHash,
            );
            if (
              (previous?.id ?? null) !== input.previousFieldWriteId ||
              (previous &&
                previous.state !== 'SUCCEEDED' &&
                previous.state !== 'REJECTED')
            )
              return null;
          } else {
            const unresolved = await transaction.larkToolOperation.findFirst({
              where: {
                action: input.action,
                targetHash,
                OR: [
                  { state: { in: ['CLAIMED', 'UNKNOWN'] } },
                  {
                    state: 'SUCCEEDED',
                    officeConfirmation: {
                      is: {
                        OR: [
                          { officeOutcome: null },
                          { officeOutcome: { not: 'SUCCEEDED' } },
                        ],
                      },
                    },
                  },
                ],
                invocation: {
                  workspaceId: input.workspaceId,
                  larkMessage: {
                    appId: input.appId,
                    tenantKey: input.tenantKey,
                  },
                },
              },
              select: { id: true },
            });
            if (unresolved) return null;
          }
        }
        const operation = await transaction.larkToolOperation.create({
          data: {
            invocationId: input.invocationId,
            operationKey,
            action: input.action,
            targetHash,
            payloadHash,
            snapshotEncrypted,
          },
          select: { id: true },
        });
        await transaction.auditEvent.create({
          data: {
            workspaceId: input.workspaceId,
            actorId: input.actorId,
            action: 'lark.tool_write_claimed',
            metadata: {
              operationId: operation.id,
              action: input.action,
              targetHash,
              payloadHash,
              invocationId: input.invocationId,
              ...(input.office
                ? {
                    executionId: input.office.executionId,
                    attemptId: input.office.attemptId,
                  }
                : {}),
            },
          },
        });
        return { operationId: operation.id };
      },
      isFieldCreate || isOfficeDocCreate
        ? { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
        : undefined,
    );
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'P2002'
    ) {
      return null;
    }
    throw error;
  }
}

export async function finishLarkToolWrite(
  prisma: PrismaClient,
  input: {
    operationId: string;
    workspaceId: string;
    actorId: string;
    succeeded: boolean;
    rejected?: true;
    result?: unknown;
    officeConfirmation?: Parameters<typeof recordLarkOfficeConfirmation>[1];
    cipher: LarkTokenCipher;
  },
): Promise<void> {
  const state = input.succeeded
    ? 'SUCCEEDED'
    : input.rejected
      ? 'REJECTED'
      : 'UNKNOWN';
  await prisma.$transaction(async (transaction) => {
    const operation = await transaction.larkToolOperation.findFirst({
      where: {
        id: input.operationId,
        state: 'CLAIMED',
        invocation: {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
        },
      },
      select: { id: true, action: true, invocationId: true },
    });
    if (!operation) throw new Error('Lark tool operation claim was lost');
    if (input.officeConfirmation) {
      if (
        !input.succeeded ||
        operation.action !== larkOfficeDocCreateAction ||
        input.officeConfirmation.operationId !== operation.id ||
        input.officeConfirmation.invocationId !== operation.invocationId ||
        input.officeConfirmation.workspaceId !== input.workspaceId ||
        input.officeConfirmation.actorId !== input.actorId
      )
        throw new Error('Invalid office transfer confirmation');
      await recordLarkOfficeConfirmation(transaction, input.officeConfirmation);
    }
    await transaction.larkToolOperation.update({
      where: { id: operation.id },
      data: {
        state,
        finishedAt: new Date(),
        providerResultEncrypted:
          input.result === undefined
            ? undefined
            : input.cipher.encrypt(
                JSON.stringify(input.result),
                `lark-operation-result:${input.workspaceId}:${operation.invocationId}`,
              ),
      },
    });
    await transaction.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        action: 'lark.tool_write_' + state.toLowerCase(),
        metadata: { operationId: operation.id, action: operation.action },
      },
    });
  });
}

async function authorizeOfficeWrite(
  transaction: Prisma.TransactionClient,
  binding: NonNullable<Parameters<typeof claimLarkToolWrite>[1]['office']>,
  input: Omit<GroupBaseWriteScope, 'group'>,
) {
  // Cancellation and callback finalization also lock the Job before changing
  // intent or status. Re-read the execution and membership while it is locked.
  const jobs = await transaction.$queryRaw<Array<{ id: string }>>`
    SELECT job."id" FROM "Job" job
    JOIN "JobAttempt" attempt ON attempt."jobId" = job."id"
    JOIN "Execution" execution ON execution."attemptId" = attempt."id"
    WHERE execution."id" = ${binding.executionId}
      AND attempt."id" = ${binding.attemptId}
      AND job."invocationId" = ${input.invocationId}
      AND job."status" = 'RUNNING' AND job."currentAttemptNumber" = attempt."number"
    FOR UPDATE OF job
  `;
  if (jobs.length !== 1) return false;
  const execution = await getActiveLarkOfficeExecution(transaction, binding);
  return (
    execution?.canWrite &&
    execution.invocationId === input.invocationId &&
    execution.workspaceId === input.workspaceId &&
    execution.actorId === input.actorId &&
    execution.appId === input.appId &&
    execution.tenantKey === input.tenantKey
  );
}
