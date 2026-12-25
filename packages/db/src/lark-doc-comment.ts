import { randomUUID } from 'node:crypto';
import type { AuthorizedInvocation } from './authorization';
import type {
  LarkDocComment,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import { parseLarkTaskControlCommand } from './lark-task-control-command';
import type { LarkTokenCipher } from './lark-token-cipher';

export type CollaborationScope = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
};
export function collaborationScope({
  workspaceId,
  appId,
  tenantKey,
}: CollaborationScope) {
  return { workspaceId, appId, tenantKey };
}
export function commentTokenContext(
  row: Pick<
    LarkDocComment,
    | 'workspaceId'
    | 'appId'
    | 'tenantKey'
    | 'invocationId'
    | 'fileDigest'
    | 'senderOpenId'
    | 'fileType'
    | 'commentId'
    | 'replyId'
  >,
) {
  return JSON.stringify([
    'comment-file-v1',
    row.workspaceId,
    row.appId,
    row.tenantKey,
    row.invocationId,
    row.fileDigest,
    row.senderOpenId,
    row.fileType,
    row.commentId,
    row.replyId,
  ]);
}

export async function recordDocComment(
  db: PrismaClient,
  input: CollaborationScope & {
    authorized: AuthorizedInvocation;
    senderOpenId: string;
    botOpenId: string;
    fileType: string;
    fileToken: string;
    fileDigest: string;
    deliveryDigest: string;
    commentId: string;
    replyId: string;
    cipher: LarkTokenCipher;
    canAccept: () => boolean;
  },
) {
  const {
    authorized: a,
    senderOpenId,
    botOpenId,
    fileType,
    fileDigest,
    deliveryDigest,
    commentId,
    replyId,
  } = input;
  if (
    a.workspaceId !== input.workspaceId ||
    a.source !== 'feishu' ||
    a.anchor !== 'comment' ||
    senderOpenId === botOpenId ||
    a.sourceEventId !== 'doc:' + deliveryDigest
  )
    return false;
  const scope = collaborationScope(input);
  const row = {
    ...scope,
    invocationId: randomUUID(),
    senderOpenId,
    botOpenId,
    fileType,
    fileDigest,
    deliveryDigest,
    commentId,
    replyId,
  };
  try {
    return await db.$transaction(async (tx) => {
      if (
        !(await tx.workspaceMember.findFirst({
          where: {
            workspaceId: a.workspaceId,
            id: a.actorId,
            larkOpenId: senderOpenId,
            active: true,
          },
          select: { id: true },
        })) ||
        !input.canAccept()
      )
        return false;
      await tx.invocation.create({
        data: {
          id: row.invocationId,
          source: 'FEISHU',
          anchor: 'COMMENT',
          workspaceId: a.workspaceId,
          actorId: a.actorId,
          conversationKey: a.conversationKey,
          instruction: 'Document comment mention',
          sourceEventId: a.sourceEventId,
          receivedAt: new Date(a.receivedAt),
        },
      });
      await tx.larkDocComment.create({
        data: {
          ...row,
          fileTokenEncrypted: input.cipher.encrypt(
            input.fileToken,
            commentTokenContext(row),
          ),
        },
      });
      await tx.auditEvent.create({
        data: {
          workspaceId: a.workspaceId,
          actorId: a.actorId,
          action: 'lark.comment_received',
          metadata: { invocationId: row.invocationId, fileType },
        },
      });
      if (!input.canAccept()) throw new Error('Ingress lease lost');
      return true;
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'P2002')
      return false;
    throw error;
  }
}

export async function continueDocComment(
  db: PrismaClient,
  input: CollaborationScope & {
    authorized: AuthorizedInvocation;
    senderOpenId: string;
    chatId: string;
    rootMessageId: string;
    canAccept: () => boolean;
  },
) {
  const { authorized: a } = input;
  if (
    a.workspaceId !== input.workspaceId ||
    a.source !== 'feishu' ||
    a.anchor !== 'message'
  )
    return false;
  return db.$transaction(async (tx) => {
    const row = await tx.larkDocComment.findFirst({
      where: {
        ...collaborationScope(input),
        rootMessageId: input.rootMessageId,
        privateChatId: input.chatId,
        opener: 'SENT',
      },
      include: { invocation: true },
    });
    if (!row) return false;
    // 此话题的每条控制消息都不再进入普通会话、办公或 GitHub 路由。
    if (
      row.senderOpenId !== input.senderOpenId ||
      row.invocation.actorId !== a.actorId ||
      row.invocation.workspaceId !== a.workspaceId ||
      !row.expiresAt ||
      row.expiresAt <= new Date() ||
      row.prompt !== 'SENT' ||
      !input.canAccept()
    )
      return true;
    if (
      !(await tx.workspaceMember.findFirst({
        where: {
          id: a.actorId,
          workspaceId: a.workspaceId,
          active: true,
          larkOpenId: input.senderOpenId,
        },
        select: { id: true },
      }))
    )
      return true;
    const command = parseLarkTaskControlCommand(a.instruction);
    const choice = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/?$/i.exec(
      a.instruction,
    )?.[1];
    const selecting = row.state === 'WAITING_REPOSITORY' && Boolean(choice);
    const confirming =
      row.state === 'WAITING_CONFIRMATION' &&
      command?.action === 'execute' &&
      command.publicPlanId &&
      (await tx.conversationPlan.findFirst({
        where: {
          sourceInvocationId: row.invocationId,
          publicId: command.publicPlanId,
          source: 'DOC_COMMENT',
          state: 'AWAITING_EXECUTION',
          expiresAt: { gt: new Date() },
          context: {
            ...collaborationScope(input),
            actorId: a.actorId,
            senderOpenId: input.senderOpenId,
            conversationKey: row.invocation.conversationKey,
          },
        },
      }));
    const reset =
      row.state === 'WAITING_CONFIRMATION' && command?.action === 'plan_reset';
    if (!selecting && !confirming && !reset) return true;
    const stored = await tx.invocation.createMany({
      data: [
        {
          source: 'FEISHU',
          anchor: 'MESSAGE',
          workspaceId: a.workspaceId,
          actorId: a.actorId,
          conversationKey: row.invocation.conversationKey,
          receivedAt: new Date(a.receivedAt),
          sourceEventId: a.sourceEventId,
          instruction: confirming
            ? '/execute ' + confirming.publicId
            : reset
              ? '/plan reset'
              : 'Select repository',
        },
      ],
      skipDuplicates: true,
    });
    if (!stored.count) return true;
    const control = await tx.invocation.findUniqueOrThrow({
      where: {
        source_sourceEventId: {
          source: 'FEISHU',
          sourceEventId: a.sourceEventId,
        },
      },
      select: { id: true },
    });
    const claimed = await tx.larkDocComment.updateMany({
      where: {
        id: row.id,
        state: row.state,
        confirmationId: null,
        expiresAt: { gt: new Date() },
        prompt: 'SENT',
      },
      data: {
        claimedAt: null,
        ...(reset
          ? { expiresAt: new Date() }
          : {
              state: 'QUEUED' as const,
              ...(selecting
                ? { repository: choice, prompt: 'PENDING' as const }
                : { confirmationId: control.id }),
            }),
      },
    });
    if (claimed.count !== 1 || !input.canAccept())
      throw new Error('Comment control changed');
    if (reset) {
      const cancelled = await tx.conversationPlan.update({
        where: {
          sourceInvocationId: row.invocationId,
          source: 'DOC_COMMENT',
          state: 'AWAITING_EXECUTION',
        },
        data: { state: 'INVALIDATED' },
        select: { contextId: true },
      });
      await tx.conversationContext.update({
        where: {
          id: cancelled.contextId,
          actorId: a.actorId,
          workspaceId: a.workspaceId,
        },
        data: { phase: 'INVALIDATED' },
      });
    }
    await tx.auditEvent.create({
      data: {
        workspaceId: a.workspaceId,
        actorId: a.actorId,
        action: reset
          ? 'lark.comment_plan_reset'
          : selecting
            ? 'lark.comment_repository_selected'
            : 'lark.comment_plan_confirmed',
        metadata: { invocationId: row.invocationId, controlId: control.id },
      },
    });
    return true;
  });
}

export const commentInclude = {
  invocation: {
    select: {
      actorId: true,
      conversationKey: true,
      sourceEventId: true,
      workspaceId: true,
    },
  },
} satisfies Prisma.LarkDocCommentInclude;
export type CommentTask = Prisma.LarkDocCommentGetPayload<{
  include: typeof commentInclude;
}>;

export async function claimDocComment(
  db: PrismaClient,
  scope: CollaborationScope & { repositoryId: string },
) {
  const where = collaborationScope(scope);
  return db.$transaction(async (tx) => {
    const now = new Date();
    const cutoff = new Date(now.getTime() - 10 * 60_000);
    // 投递过程中进程中断时，保留业务状态并关闭该通道的重发入口。
    for (const channel of ['prompt', 'progress'] as const) {
      await tx.larkDocComment.updateMany({
        where: { ...where, [channel]: 'CLAIMED', updatedAt: { lt: cutoff } },
        data: { [channel]: 'UNKNOWN' },
      });
    }
    const candidate = await tx.larkDocComment.findFirst({
      where: {
        ...where,
        invocation: {
          workspaceId: scope.workspaceId,
          source: 'FEISHU',
          anchor: 'COMMENT',
          larkMessage: { is: null },
        },
        OR: [
          {
            state: 'QUEUED',
            OR: [{ repositoryId: null }, { repositoryId: scope.repositoryId }],
          },
          { state: 'QUEUED', expiresAt: { lte: now } },
          {
            state: 'WAITING_PR',
            repositoryId: scope.repositoryId,
            invocation: {
              job: { status: { in: ['COMPLETED', 'FAILED', 'CANCELLED'] } },
            },
          },
          {
            state: { in: ['WAITING_REPOSITORY', 'WAITING_CONFIRMATION'] },
            expiresAt: { lte: now },
          },
          {
            state: 'CLAIMED',
            claimedAt: { lt: cutoff },
          },
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: commentInclude,
    });
    if (!candidate) return null;
    const abandoned = candidate.state === 'CLAIMED';
    const claimed = await tx.larkDocComment.updateMany({
      where: {
        ...where,
        id: candidate.id,
        state: candidate.state,
        updatedAt: candidate.updatedAt,
      },
      data: abandoned
        ? {
            state: 'UNKNOWN',
            ...Object.fromEntries(
              (
                [
                  'opener',
                  'prompt',
                  'progress',
                  'documentReply',
                  'privateReply',
                ] as const
              )
                .filter((key) => candidate[key] === 'CLAIMED')
                .map((key) => [key, 'UNKNOWN']),
            ),
          }
        : { state: 'CLAIMED', claimedAt: now },
    });
    if (!claimed.count) return null;
    await tx.auditEvent.create({
      data: {
        workspaceId: candidate.workspaceId,
        actorId: candidate.invocation.actorId,
        action: abandoned ? 'lark.comment_unknown' : 'lark.comment_claimed',
        metadata: {
          invocationId: candidate.invocationId,
          previous: candidate.state,
        },
      },
    });
    if (abandoned) return null;
    return { ...candidate, claimedAt: now };
  });
}
