import {
  type InboundAttachmentReference,
  inboundAttachmentReferenceSchema,
} from '@deepauto/contracts';
import type { AuthorizedInvocation } from './authorization';
import { Prisma, type PrismaClient } from './generated/prisma/client';
import { parseLarkTaskControlCommand } from './lark-task-control-command';
import type { LarkTokenCipher } from './lark-token-cipher';

type LarkAnchor = {
  appId: string;
  tenantKey: string;
  chatId: string;
  messageId: string;
};

const githubAutomationGroupContext = 'GITHUB_AUTOMATION_GROUP';

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export async function createOrGetLarkMessage(
  prisma: PrismaClient,
  input: {
    authorized: AuthorizedInvocation;
    anchor: LarkAnchor;
    senderOpenId: string;
    chatType: 'p2p' | 'group';
    conversationEnabled?: boolean;
    repositoryAnalysisEnabled?: boolean;
    githubAutomation?: boolean;
    githubAutomationGroup?: boolean;
    attachments?: readonly InboundAttachmentReference[];
    attachmentCipher?: LarkTokenCipher;
  },
): Promise<{ invocationId: string; larkMessageId: string; created: boolean }> {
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
  const analysisCommand =
    /^(?:\/analy[sz]e|\/analysis|分析仓库|分析代码)(?:\s|$)|^PR编号|^最近.*PR/i.test(
      input.authorized.instruction.trim(),
    );
  const control = parseLarkTaskControlCommand(input.authorized.instruction);
  // This is server configuration, never an event-supplied kind. Once a scope
  // has used v1, keep routing it to v1 workers even while the flag is disabled.
  const conversationProtocol =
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
  try {
    const invocation = await prisma.invocation.create({
      data: {
        source: 'FEISHU',
        workspaceId: input.authorized.workspaceId,
        actorId: input.authorized.actorId,
        conversationKey: input.authorized.conversationKey,
        anchor: 'MESSAGE',
        instruction: input.authorized.instruction,
        sourceEventId: input.authorized.sourceEventId,
        receivedAt: new Date(input.authorized.receivedAt),
        larkMessage: {
          create: {
            ...input.anchor,
            senderOpenId: input.senderOpenId,
            chatType: input.chatType === 'p2p' ? 'P2P' : 'GROUP',
            contextSource:
              attachmentReferences.length || attachmentCommand
                ? 'ATTACHMENT_BOUND'
                : restrictLegacyPullRequest && !conversationProtocol
                  ? githubAutomationGroupContext
                  : 'UNCLASSIFIED',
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
            kind:
              attachmentReferences.length ||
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
                          : 'CHAT',
            // Controls reply directly; no separate reaction is required.
            acknowledgement: control ? 'SKIPPED' : 'PENDING',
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
    });
    return {
      invocationId: invocation.id,
      larkMessageId:
        invocation.larkMessage?.id ??
        (() => {
          throw new Error('Lark message creation was not returned');
        })(),
      created: true,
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
        id: true,
        invocationId: true,
        invocation: {
          select: {
            workspaceId: true,
            actorId: true,
            sourceEventId: true,
            conversationKey: true,
          },
        },
      },
    });
    if (
      !existing ||
      existing.chatId !== input.anchor.chatId ||
      existing.senderOpenId !== input.senderOpenId ||
      existing.chatType !== (input.chatType === 'p2p' ? 'P2P' : 'GROUP') ||
      existing.invocation.workspaceId !== input.authorized.workspaceId ||
      existing.invocation.actorId !== input.authorized.actorId ||
      existing.invocation.sourceEventId !== input.authorized.sourceEventId ||
      existing.invocation.conversationKey !== input.authorized.conversationKey
    ) {
      throw new Error('Lark message identity conflict');
    }
    if (input.githubAutomation && existing.kind !== 'GITHUB_AUTOMATION') {
      throw new Error('Lark message was already admitted to another route');
    }
    return {
      invocationId: existing.invocationId,
      larkMessageId: existing.id,
      created: false,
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
  input: {
    appId: string;
    tenantKey: string;
    workspaceId: string;
    reactionFirstChatId?: string;
  },
): Promise<ClaimedLarkMessage | null> {
  const reactionFirst = input.reactionFirstChatId
    ? Prisma.sql`
      AND NOT (
        message."chatType" = 'GROUP'::"LarkChatType"
        AND message."chatId" = ${input.reactionFirstChatId}
        AND message."kind" IN ('CHAT'::"LarkMessageKind", 'CONVERSATION'::"LarkMessageKind")
        AND message."acknowledgement" IN ('PENDING'::"LarkDeliveryState", 'CLAIMED'::"LarkDeliveryState")
        AND EXISTS (
          SELECT 1 FROM "WorkspaceMember" AS sender
          WHERE sender."id" = invocation."actorId"
            AND sender."workspaceId" = invocation."workspaceId"
            AND sender."larkOpenId" = message."senderOpenId"
            AND sender."active" = true
        )
      )
    `
    : Prisma.empty;
  const eligible = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT message."id"
    FROM "LarkMessage" AS message
    JOIN "Invocation" AS invocation ON invocation."id" = message."invocationId"
    WHERE message."appId" = ${input.appId}
      AND message."tenantKey" = ${input.tenantKey}
      AND message."kind" IN ('CHAT'::"LarkMessageKind", 'CONVERSATION'::"LarkMessageKind", 'REPOSITORY_ANALYSIS'::"LarkMessageKind")
      AND message."processingState" = 'QUEUED'::"LarkProcessingState"
      AND invocation."workspaceId" = ${input.workspaceId}
      ${reactionFirst}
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
