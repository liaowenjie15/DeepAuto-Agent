import { createHash } from 'node:crypto';
import {
  codexFeishuCapabilityId,
  codexFeishuOfficeCapabilityId,
  codexFeishuPilotTextSchema,
  codexSmokeRepositoryId,
  createAdmittedSnapshot,
  type InboundAttachmentReference,
  inboundAttachmentReferenceSchema,
} from '@deepauto/contracts';
import type { AuthorizedInvocation } from './authorization';
import type {
  LarkCodexCardStage,
  LarkMessageKind,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import { enqueueInvocationJob, invocationJobData } from './invocation-service';
import { parseLarkTaskControlCommand } from './lark-task-control-command';
import type { LarkTokenCipher } from './lark-token-cipher';

type LarkAnchor = {
  appId: string;
  tenantKey: string;
  chatId: string;
  messageId: string;
};

const githubAutomationGroupContext = 'GITHUB_AUTOMATION_GROUP';
const githubAutomationRoutePrefix = 'GITHUB_AUTOMATION_ROUTE:';
type LarkScope = { appId: string; tenantKey: string; workspaceId: string };

type PersistedLarkMessage = {
  invocationId: string;
  larkMessageId: string;
  kind: LarkMessageKind;
  jobId?: string;
  created: boolean;
};

export function isLarkRepositoryAnalysisInstruction(
  instruction: string,
): boolean {
  return /^(?:\/analy[sz]e|\/analysis|分析仓库|分析代码)(?:\s|$)|^PR编号|^最近.*PR/i.test(
    instruction.trim(),
  );
}

const codexCapabilityIds = [
  codexFeishuCapabilityId,
  codexFeishuOfficeCapabilityId,
];
const codexJobWhere = { capabilityId: { in: codexCapabilityIds } };
const terminalJobStatuses = ['COMPLETED', 'FAILED', 'CANCELLED'] as const;

export function larkCodexMessageWhere(scope: LarkScope) {
  return {
    appId: scope.appId,
    tenantKey: scope.tenantKey,
    kind: { in: ['CODEX_FEISHU_QA', 'CODEX_FEISHU_OFFICE'] },
    invocation: {
      source: 'FEISHU',
      workspaceId: scope.workspaceId,
      repositoryId: codexSmokeRepositoryId,
      job: { is: codexJobWhere },
    },
  } satisfies Prisma.LarkMessageWhereInput;
}

export function terminalLarkCodexJobs() {
  return { ...codexJobWhere, status: { in: [...terminalJobStatuses] } };
}

export async function listPendingLarkCodexCards(
  prisma: PrismaClient,
  scope: LarkScope,
) {
  const where = larkCodexMessageWhere(scope);
  return prisma.larkMessage.findMany({
    where: {
      ...where,
      OR: [
        { codexCardDelivery: 'PENDING' },
        {
          codexCardDelivery: 'SENT',
          codexCardStage: 'QUEUED',
          invocation: {
            ...where.invocation,
            job: {
              is: {
                ...codexJobWhere,
                status: 'RUNNING',
                attempts: {
                  some: {
                    status: 'RUNNING',
                    execution: {
                      is: {
                        ...codexJobWhere,
                        status: 'RUNNING',
                        externalRunId: { not: null },
                        bootstrapUsedAt: { not: null },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        {
          codexCardDelivery: 'SENT',
          codexCardStage: { in: ['QUEUED', 'RUNNING'] },
          invocation: {
            ...where.invocation,
            job: { is: terminalLarkCodexJobs() },
          },
        },
      ],
    },
    orderBy: { ingressSequence: 'asc' },
    take: 20,
    select: {
      id: true,
      kind: true,
      invocationId: true,
      appId: true,
      tenantKey: true,
      chatId: true,
      chatType: true,
      messageId: true,
      senderOpenId: true,
      codexCardStage: true,
      codexCardMessageId: true,
      codexCardDelivery: true,
      invocation: {
        select: {
          actorId: true,
          job: {
            select: {
              status: true,
              attempts: {
                orderBy: { number: 'desc' },
                take: 1,
                select: { execution: { select: { status: true } } },
              },
            },
          },
        },
      },
    },
  });
}

export async function claimLarkCodexCard(
  prisma: PrismaClient,
  scope: LarkScope,
  candidate: Pick<
    Awaited<ReturnType<typeof listPendingLarkCodexCards>>[number],
    'id' | 'codexCardDelivery' | 'codexCardStage' | 'codexCardMessageId'
  >,
): Promise<Date | null> {
  if (
    candidate.codexCardDelivery !== 'PENDING' &&
    candidate.codexCardDelivery !== 'SENT'
  )
    return null;
  const now = new Date();
  const claimed = await prisma.larkMessage.updateMany({
    where: {
      ...larkCodexMessageWhere(scope),
      id: candidate.id,
      codexCardDelivery: candidate.codexCardDelivery,
      codexCardStage: candidate.codexCardStage,
      codexCardMessageId: candidate.codexCardMessageId,
    },
    data: { codexCardDelivery: 'CLAIMED', codexCardClaimedAt: now },
  });
  return claimed.count === 1 ? now : null;
}

export async function finishLarkCodexCard(
  prisma: PrismaClient,
  scope: LarkScope,
  input: {
    id: string;
    claimedAt: Date;
    stage: LarkCodexCardStage;
    messageId?: string;
  },
): Promise<void> {
  await prisma.larkMessage.updateMany({
    where: {
      ...larkCodexMessageWhere(scope),
      id: input.id,
      codexCardDelivery: 'CLAIMED',
      codexCardClaimedAt: input.claimedAt,
    },
    data: input.messageId
      ? {
          codexCardDelivery: 'SENT',
          codexCardMessageId: input.messageId,
          codexCardStage: input.stage,
        }
      : { codexCardDelivery: 'UNKNOWN' },
  });
}

export async function markStaleLarkCodexCardsUnknown(
  prisma: PrismaClient,
  scope: LarkScope,
  before: Date,
): Promise<void> {
  await prisma.larkMessage.updateMany({
    where: {
      ...larkCodexMessageWhere(scope),
      codexCardDelivery: 'CLAIMED',
      codexCardClaimedAt: { lt: before },
    },
    data: { codexCardDelivery: 'UNKNOWN' },
  });
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

// 只有已确定的准入拒绝可以正常结束事件。数据访问异常必须传回入站层。
export class LarkMessageAdmissionRejected extends Error {}

export async function createOrGetLarkMessage(
  prisma: PrismaClient,
  input: {
    authorized: AuthorizedInvocation;
    anchor: LarkAnchor;
    senderOpenId: string;
    chatType: 'p2p' | 'group';
    conversationEnabled?: boolean;
    repositoryAnalysisEnabled?: boolean;
    githubAutomation?: 'reserve' | 'authorized';
    githubAutomationGroup?: boolean;
    codexFeishu?: { idempotencyKey: string; officePolicyHash?: string };
    attachments?: readonly InboundAttachmentReference[];
    attachmentCipher?: LarkTokenCipher;
  },
): Promise<PersistedLarkMessage> {
  if (input.authorized.source !== 'feishu') {
    throw new Error('Lark message requires a Feishu invocation');
  }

  const attachmentReferences =
    input.attachments?.map((item) =>
      inboundAttachmentReferenceSchema.parse(item),
    ) ?? [];
  if (
    attachmentReferences.length > 3 ||
    (attachmentReferences.length && !input.attachmentCipher)
  )
    throw new Error('Attachment admission invalid');
  const attachmentCommand = /^(?:\/attachment|\/artifact)(?:\s|$)/i.test(
    input.authorized.instruction.trim(),
  );
  const analysisCommand = isLarkRepositoryAnalysisInstruction(
    input.authorized.instruction,
  );
  const control = parseLarkTaskControlCommand(input.authorized.instruction);
  const codex = input.codexFeishu;
  const officePolicyHash = codex?.officePolicyHash;
  const codexCapabilityId = officePolicyHash
    ? codexFeishuOfficeCapabilityId
    : codexFeishuCapabilityId;
  if (
    codex &&
    ((officePolicyHash !== undefined &&
      (typeof officePolicyHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(officePolicyHash))) ||
      attachmentReferences.length ||
      attachmentCommand ||
      analysisCommand ||
      control ||
      !codexFeishuPilotTextSchema.safeParse(input.authorized.instruction)
        .success)
  )
    throw new LarkMessageAdmissionRejected(
      'Feishu Codex message admission is invalid',
    );
  // This is server configuration, never an event-supplied kind. Once a scope
  // has used v1, keep routing it to v1 workers even while the flag is disabled.
  const conversationProtocol =
    !codex &&
    !control &&
    (input.conversationEnabled === true ||
      (input.conversationEnabled === false &&
        Boolean(
          await prisma.conversationContext.findFirst({
            where: {
              workspaceId: input.authorized.workspaceId,
              appId: input.anchor.appId,
              tenantKey: input.anchor.tenantKey,
              actorId: input.authorized.actorId,
              conversationKey: input.authorized.conversationKey,
            },
            select: { id: true },
          }),
        )));
  // CONVERSATION messages are ineligible for the legacy CHAT PR tool at the DB boundary.
  const restrictLegacyPullRequest =
    input.chatType === 'group' && input.githubAutomationGroup === true;
  // An OAuth or rejection receipt must not hold the body of an unadmitted
  // automation request. Bind the reservation to the original text by digest.
  const automationRoute = input.githubAutomation
    ? githubAutomationRoutePrefix +
      createHash('sha256').update(input.authorized.instruction).digest('hex')
    : undefined;
  const kind: LarkMessageKind = codex
    ? officePolicyHash
      ? 'CODEX_FEISHU_OFFICE'
      : 'CODEX_FEISHU_QA'
    : attachmentReferences.length ||
        /^\/attachment(?:\s|$)/i.test(input.authorized.instruction.trim())
      ? 'ATTACHMENT'
      : attachmentCommand
        ? 'ARTIFACT_CONTROL'
        : input.githubAutomation
          ? 'GITHUB_AUTOMATION'
          : analysisCommand
            ? 'REPOSITORY_ANALYSIS'
            : control
              ? /^(?:\/plan|\/execute|方案|执行方案)(?:\s|$)/.test(
                  input.authorized.instruction.trim(),
                )
                ? 'PLAN_CONTROL'
                : 'TASK_CONTROL'
              : conversationProtocol || restrictLegacyPullRequest
                ? 'CONVERSATION'
                : 'CHAT';
  try {
    const query = {
      data: {
        source: 'FEISHU',
        workspaceId: input.authorized.workspaceId,
        actorId: input.authorized.actorId,
        conversationKey: input.authorized.conversationKey,
        anchor: 'MESSAGE',
        instruction:
          input.githubAutomation === 'reserve'
            ? ''
            : input.authorized.instruction,
        sourceEventId: input.authorized.sourceEventId,
        receivedAt: new Date(input.authorized.receivedAt),
        ...(codex
          ? {
              repositoryId: codexSmokeRepositoryId,
              job: {
                create: invocationJobData(
                  input.authorized.conversationKey,
                  codex.idempotencyKey,
                  createAdmittedSnapshot(codexCapabilityId, 'feishu'),
                ),
              },
            }
          : {}),
        larkMessage: {
          create: {
            ...input.anchor,
            senderOpenId: input.senderOpenId,
            chatType: input.chatType === 'p2p' ? 'P2P' : 'GROUP',
            contextSource:
              officePolicyHash ??
              automationRoute ??
              (attachmentReferences.length || attachmentCommand
                ? 'ATTACHMENT_BOUND'
                : restrictLegacyPullRequest && !conversationProtocol
                  ? githubAutomationGroupContext
                  : 'UNCLASSIFIED'),
            ...(attachmentReferences.length
              ? {
                  inboundAttachments: {
                    create: attachmentReferences.map((reference, index) => ({
                      workspaceId: input.authorized.workspaceId,
                      actorId: input.authorized.actorId,
                      index,
                      kind: reference.kind,
                      referenceEncrypted: input.attachmentCipher!.encrypt(
                        JSON.stringify(reference),
                        JSON.stringify([
                          'attachment-reference.v1',
                          input.authorized.workspaceId,
                          input.authorized.actorId,
                          input.anchor.appId,
                          input.anchor.tenantKey,
                          input.anchor.messageId,
                          index,
                        ]),
                      ),
                      expiresAt: new Date(Date.now() + 7 * 86400_000),
                    })),
                  },
                }
              : {}),
            kind,
            // Controls reply directly; no separate reaction is required.
            acknowledgement: control ? 'SKIPPED' : 'PENDING',
            ...(codex ? { codexCardDelivery: 'PENDING' } : {}),
            ...(control
              ? {
                  taskControl: {
                    create: {
                      workspaceId: input.authorized.workspaceId,
                      actorId: input.authorized.actorId,
                      action: control.action,
                      scope: control.scope,
                      publicTaskId: control.publicTaskId,
                      page: control.page,
                      notificationMode: control.notificationMode,
                      publicPlanId: control.publicPlanId,
                    },
                  },
                }
              : {}),
          },
        },
      },
      select: { id: true, larkMessage: { select: { id: true } } },
    } satisfies Prisma.InvocationCreateArgs;
    if (codex) {
      return await prisma.$transaction(
        async (transaction): Promise<PersistedLarkMessage> => {
          const created = await transaction.invocation.create({
            ...query,
            select: { ...query.select, job: { select: { id: true } } },
          });
          if (!created.job || !created.larkMessage)
            throw new Error('Feishu Codex admission is incomplete');
          const [member, repository] = await Promise.all([
            transaction.workspaceMember.findFirst({
              where: {
                id: input.authorized.actorId,
                workspaceId: input.authorized.workspaceId,
                larkOpenId: input.senderOpenId,
                active: true,
              },
              select: { id: true },
            }),
            transaction.workspaceRepository.findFirst({
              where: {
                workspaceId: input.authorized.workspaceId,
                providerRepositoryId: codexSmokeRepositoryId,
                enabled: true,
              },
              select: { id: true },
            }),
          ]);
          if (!member || !repository)
            throw new LarkMessageAdmissionRejected(
              'Feishu Codex authorization is unavailable',
            );
          await enqueueInvocationJob(transaction, created.job.id);
          return {
            invocationId: created.id,
            larkMessageId: created.larkMessage.id,
            kind,
            jobId: created.job.id,
            created: true,
          };
        },
      );
    }
    const invocation = await prisma.invocation.create(query);
    if (!invocation.larkMessage)
      throw new Error('Lark message creation was not returned');
    return {
      invocationId: invocation.id,
      larkMessageId: invocation.larkMessage.id,
      created: true,
      kind,
    };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;

    const existing = await prisma.larkMessage.findUnique({
      where: {
        appId_tenantKey_messageId: {
          appId: input.anchor.appId,
          tenantKey: input.anchor.tenantKey,
          messageId: input.anchor.messageId,
        },
      },
      select: {
        chatId: true,
        senderOpenId: true,
        chatType: true,
        kind: true,
        contextSource: true,
        id: true,
        invocationId: true,
        invocation: {
          select: {
            workspaceId: true,
            actorId: true,
            sourceEventId: true,
            conversationKey: true,
            job: { select: { id: true, capabilityId: true } },
          },
        },
      },
    });
    // 同一事务里的入队记录也有唯一约束。查不到原消息就不能认定是重投。
    if (!existing) throw new Error('Lark message creation was not returned');
    if (
      existing.chatId !== input.anchor.chatId ||
      existing.senderOpenId !== input.senderOpenId ||
      existing.chatType !== (input.chatType === 'p2p' ? 'P2P' : 'GROUP') ||
      existing.invocation.workspaceId !== input.authorized.workspaceId ||
      existing.invocation.actorId !== input.authorized.actorId ||
      existing.invocation.sourceEventId !== input.authorized.sourceEventId ||
      existing.invocation.conversationKey !== input.authorized.conversationKey
    ) {
      throw new LarkMessageAdmissionRejected('Lark message identity conflict');
    }
    const job = existing.invocation.job;
    if (
      (existing.kind === 'CODEX_FEISHU_QA' &&
        job?.capabilityId !== codexFeishuCapabilityId) ||
      (existing.kind === 'CODEX_FEISHU_OFFICE' &&
        job?.capabilityId !== codexFeishuOfficeCapabilityId)
    )
      throw new LarkMessageAdmissionRejected(
        'Feishu Codex route has no matching job',
      );
    if (
      automationRoute &&
      existing.kind === 'GITHUB_AUTOMATION' &&
      existing.contextSource.startsWith(githubAutomationRoutePrefix)
    ) {
      if (existing.contextSource !== automationRoute)
        throw new Error('GitHub automation route identity conflict');
      if (input.githubAutomation === 'authorized') {
        const updated = await prisma.invocation.updateMany({
          where: {
            id: existing.invocationId,
            source: 'FEISHU',
            workspaceId: input.authorized.workspaceId,
            actorId: input.authorized.actorId,
            larkMessage: {
              is: { id: existing.id, contextSource: automationRoute },
            },
            instruction: { in: ['', input.authorized.instruction] },
          },
          data: { instruction: input.authorized.instruction },
        });
        if (updated.count !== 1)
          throw new Error('GitHub automation admission route is unavailable');
      }
    }
    return {
      invocationId: existing.invocationId,
      larkMessageId: existing.id,
      created: false,
      kind: existing.kind,
      jobId: job?.id,
    };
  }
}

export async function claimLarkDelivery(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    invocationId: string;
    kind: 'acknowledgement' | 'finalReply';
  },
): Promise<LarkAnchor | null> {
  const claimed = await prisma.larkMessage.updateMany({
    where: {
      invocationId: input.invocationId,
      invocation: { workspaceId: input.workspaceId },
      [input.kind]: 'PENDING',
    },
    data: {
      [input.kind]: 'CLAIMED',
      [input.kind === 'acknowledgement' ? 'acknowledgementAt' : 'finalReplyAt']:
        new Date(),
    },
  });
  if (claimed.count !== 1) return null;

  const anchor = await prisma.larkMessage.findUnique({
    where: { invocationId: input.invocationId },
    select: {
      appId: true,
      tenantKey: true,
      chatId: true,
      messageId: true,
    },
  });
  if (!anchor) throw new Error('Claimed Lark delivery has no anchor');
  return anchor;
}

export async function finishLarkDelivery(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    invocationId: string;
    kind: 'acknowledgement' | 'finalReply';
    sent: boolean;
    replyMessageId?: string;
  },
): Promise<void> {
  const updated = await prisma.larkMessage.updateMany({
    where: {
      invocationId: input.invocationId,
      invocation: { workspaceId: input.workspaceId },
      [input.kind]: 'CLAIMED',
    },
    data: {
      [input.kind]: input.sent ? 'SENT' : 'UNKNOWN',
      ...(input.kind === 'acknowledgement'
        ? { acknowledgementAt: new Date() }
        : {
            finalReplyAt: new Date(),
            finalReplyMessageId: input.sent ? input.replyMessageId : undefined,
          }),
    },
  });
  if (updated.count !== 1) throw new Error('Lark delivery claim was lost');
}

export type ClaimedLarkMessage = {
  id: string;
  invocationId: string;
  workspaceId: string;
  actorId: string;
  senderOpenId: string;
  instruction: string;
  conversationProtocol: boolean;
  legacyPullRequestAllowed: boolean;
  conversationKey: string;
  chatType: 'p2p' | 'group';
  anchor: LarkAnchor;
};

export async function claimNextLarkMessage(
  prisma: PrismaClient,
  input: { appId: string; tenantKey: string; workspaceId: string },
): Promise<ClaimedLarkMessage | null> {
  const eligible = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT message."id"
    FROM "LarkMessage" AS message
    JOIN "Invocation" AS invocation ON invocation."id" = message."invocationId"
    WHERE message."appId" = ${input.appId}
      AND message."tenantKey" = ${input.tenantKey}
      AND message."kind" IN ('CHAT'::"LarkMessageKind", 'CONVERSATION'::"LarkMessageKind", 'REPOSITORY_ANALYSIS'::"LarkMessageKind")
      AND message."processingState" = 'QUEUED'::"LarkProcessingState"
      AND invocation."workspaceId" = ${input.workspaceId}
      AND NOT EXISTS (
        SELECT 1
        FROM "LarkMessage" AS prior
        JOIN "Invocation" AS prior_invocation ON prior_invocation."id" = prior."invocationId"
        WHERE prior."appId" = message."appId"
          AND prior."tenantKey" = message."tenantKey"
          AND prior_invocation."workspaceId" = invocation."workspaceId"
          AND prior_invocation."conversationKey" = invocation."conversationKey"
          AND prior."kind" IN ('CHAT'::"LarkMessageKind", 'PLAN_EXECUTION'::"LarkMessageKind", 'CONVERSATION'::"LarkMessageKind", 'REPOSITORY_ANALYSIS'::"LarkMessageKind", 'ATTACHMENT'::"LarkMessageKind", 'ARTIFACT_CONTROL'::"LarkMessageKind")
          AND prior."processingState" IN (
            'QUEUED'::"LarkProcessingState",
            'CLAIMED'::"LarkProcessingState",
            'WAITING_PR'::"LarkProcessingState",
            'WAITING_ANALYSIS'::"LarkProcessingState"
          )
          AND (
            prior."createdAt" < message."createdAt"
            OR (prior."createdAt" = message."createdAt" AND prior."id" < message."id")
          )
      )
    ORDER BY message."createdAt", message."id"
    LIMIT 1
  `;
  const candidateId = eligible[0]?.id;
  if (!candidateId) return null;
  const candidate = await prisma.larkMessage.findUnique({
    where: { id: candidateId },
    include: {
      invocation: {
        select: {
          workspaceId: true,
          actorId: true,
          instruction: true,
          conversationKey: true,
        },
      },
    },
  });
  if (
    !candidate ||
    candidate.appId !== input.appId ||
    candidate.tenantKey !== input.tenantKey
  )
    return null;

  const claimed = await prisma.larkMessage.updateMany({
    where: {
      id: candidate.id,
      appId: input.appId,
      tenantKey: input.tenantKey,
      processingState: 'QUEUED',
      kind: { in: ['CHAT', 'CONVERSATION', 'REPOSITORY_ANALYSIS'] },
      invocation: { workspaceId: input.workspaceId },
    },
    data: { processingState: 'CLAIMED', processingStartedAt: new Date() },
  });
  if (claimed.count !== 1) return null;

  const member = await prisma.workspaceMember.findFirst({
    where: {
      id: candidate.invocation.actorId,
      workspaceId: candidate.invocation.workspaceId,
      active: true,
      larkOpenId: candidate.senderOpenId,
    },
    select: { id: true },
  });
  if (!member) {
    await prisma.larkMessage.updateMany({
      where: { id: candidate.id, processingState: 'CLAIMED' },
      data: { processingState: 'FAILED', processingFinishedAt: new Date() },
    });
    return null;
  }

  return {
    id: candidate.id,
    invocationId: candidate.invocationId,
    workspaceId: candidate.invocation.workspaceId,
    actorId: candidate.invocation.actorId,
    senderOpenId: candidate.senderOpenId,
    instruction: candidate.invocation.instruction,
    conversationProtocol:
      candidate.kind === 'CONVERSATION' &&
      candidate.contextSource !== githubAutomationGroupContext,
    legacyPullRequestAllowed: candidate.kind === 'CHAT',
    conversationKey: candidate.invocation.conversationKey,
    chatType: candidate.chatType === 'P2P' ? 'p2p' : 'group',
    anchor: {
      appId: candidate.appId,
      tenantKey: candidate.tenantKey,
      chatId: candidate.chatId,
      messageId: candidate.messageId,
    },
  };
}

export async function markStaleLarkMessagesUnknown(
  prisma: PrismaClient,
  input: {
    appId: string;
    tenantKey: string;
    workspaceId: string;
    before: Date;
    kind?:
      | 'CHAT'
      | 'TASK_CONTROL'
      | 'PLAN_CONTROL'
      | 'PLAN_EXECUTION'
      | 'CONVERSATION'
      | 'REPOSITORY_ANALYSIS'
      | 'ATTACHMENT'
      | 'ARTIFACT_CONTROL'
      | {
          in: Array<
            | 'CHAT'
            | 'PLAN_EXECUTION'
            | 'CONVERSATION'
            | 'REPOSITORY_ANALYSIS'
            | 'ATTACHMENT'
            | 'ARTIFACT_CONTROL'
            | 'TASK_CONTROL'
            | 'PLAN_CONTROL'
          >;
        };
  },
): Promise<number> {
  const result = await prisma.larkMessage.updateMany({
    where: {
      appId: input.appId,
      tenantKey: input.tenantKey,
      invocation: { workspaceId: input.workspaceId },
      kind: input.kind,
      processingState: 'CLAIMED',
      processingStartedAt: { lt: input.before },
    },
    data: { processingState: 'UNKNOWN', processingFinishedAt: new Date() },
  });
  return result.count;
}

export async function markStaleLarkDeliveriesUnknown(
  prisma: PrismaClient,
  input: {
    appId: string;
    tenantKey: string;
    workspaceId: string;
    before: Date;
    kind?:
      | 'CHAT'
      | 'TASK_CONTROL'
      | 'PLAN_CONTROL'
      | 'PLAN_EXECUTION'
      | 'CONVERSATION'
      | 'REPOSITORY_ANALYSIS'
      | 'ATTACHMENT'
      | 'ARTIFACT_CONTROL'
      | {
          in: Array<
            | 'CHAT'
            | 'CODEX_FEISHU_QA'
            | 'CODEX_FEISHU_OFFICE'
            | 'PLAN_EXECUTION'
            | 'CONVERSATION'
            | 'REPOSITORY_ANALYSIS'
            | 'ATTACHMENT'
            | 'ARTIFACT_CONTROL'
            | 'TASK_CONTROL'
            | 'PLAN_CONTROL'
          >;
        };
  },
): Promise<void> {
  const scope = {
    kind: input.kind,
    appId: input.appId,
    tenantKey: input.tenantKey,
    invocation: { workspaceId: input.workspaceId },
  };

  await prisma.$transaction(async (transaction) => {
    const acknowledgements = await transaction.larkMessage.findMany({
      where: {
        ...scope,
        acknowledgement: 'CLAIMED',
        acknowledgementAt: { lt: input.before },
      },
      select: { id: true, invocationId: true },
      take: 100,
    });
    for (const acknowledgement of acknowledgements) {
      const updated = await transaction.larkMessage.updateMany({
        where: {
          id: acknowledgement.id,
          acknowledgement: 'CLAIMED',
          acknowledgementAt: { lt: input.before },
        },
        data: { acknowledgement: 'UNKNOWN' },
      });
      if (updated.count !== 1) continue;
      await transaction.auditEvent.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: null,
          action: 'lark.delivery_acknowledgement_unknown',
          metadata: { invocationId: acknowledgement.invocationId },
        },
      });
    }

    const finalReplies = await transaction.larkMessage.findMany({
      where: {
        ...scope,
        finalReply: 'CLAIMED',
        finalReplyAt: { lt: input.before },
      },
      select: { id: true, invocationId: true },
      take: 100,
    });
    for (const finalReply of finalReplies) {
      const updated = await transaction.larkMessage.updateMany({
        where: {
          id: finalReply.id,
          finalReply: 'CLAIMED',
          finalReplyAt: { lt: input.before },
        },
        data: { finalReply: 'UNKNOWN' },
      });
      if (updated.count !== 1) continue;
      await transaction.auditEvent.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: null,
          action: 'lark.delivery_final_reply_unknown',
          metadata: { invocationId: finalReply.invocationId },
        },
      });
    }
  });
}

export async function finishLarkProcessing(
  prisma: PrismaClient,
  input: {
    id: string;
    workspaceId: string;
    state:
      | 'WAITING_ANALYSIS'
      | 'WAITING_PR'
      | 'COMPLETED'
      | 'FAILED'
      | 'UNKNOWN';
    finalText?: string;
  },
): Promise<void> {
  const updated = await prisma.larkMessage.updateMany({
    where: {
      id: input.id,
      processingState: 'CLAIMED',
      invocation: { workspaceId: input.workspaceId },
    },
    data: {
      processingState: input.state,
      finalText: input.finalText,
      processingFinishedAt: ['WAITING_PR', 'WAITING_ANALYSIS'].includes(
        input.state,
      )
        ? null
        : new Date(),
    },
  });
  if (updated.count !== 1) throw new Error('Lark processing claim was lost');
}
