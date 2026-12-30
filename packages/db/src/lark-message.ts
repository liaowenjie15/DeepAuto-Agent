import { createHash } from 'node:crypto';
import {
  codexFeishuNativeCapabilityId,
  codexFeishuNativeTextSchema,
  codexFeishuOfficeCapabilityId,
  codexFeishuPilotTextSchema,
  codexFeishuQuestionIds,
  codexFeishuSupplementTextSchema,
  codexSmokeRepositoryId,
  createAdmittedSnapshot,
  type InboundAttachmentReference,
  inboundAttachmentReferenceSchema,
  isFeishuQuestionCapability,
  officeControl,
  officeReadSource,
} from '@deepauto/contracts';
import type { AuthorizedInvocation } from './authorization';
import type {
  LarkCodexCardStage,
  LarkMessageKind,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import { enqueueInvocationJob, invocationJobData } from './invocation-service';
import type { AnalysisRepository, CodeReply } from './lark-active-task';
import { inboundAttachmentData } from './lark-attachment';
import { reserveLarkFeedback } from './lark-feedback';
import { bindOfficeControl } from './lark-office-control';
import { recordOfficeAdmissionStops } from './lark-office-notice';
import { isSafeAnalysisQuestion } from './lark-repository-analysis';
import {
  isLarkResponderText,
  larkResponderBinding,
  recordNativeAdmission,
} from './lark-responder';
import { parseLarkTaskControlCommand } from './lark-task-control-command';
import {
  admitLarkChatSupplement,
  githubAutomationGroupContext,
  isLarkSupplementCandidate,
  settleLarkChatSupplements,
} from './lark-task-supplement';
import type { LarkTokenCipher } from './lark-token-cipher';
import { type LarkMention, larkMentions } from './team-directory';

type LarkAnchor = {
  appId: string;
  tenantKey: string;
  chatId: string;
  messageId: string;
};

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
  ...codexFeishuQuestionIds,
  codexFeishuNativeCapabilityId,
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
          nativeRun: { is: null },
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
      finalReply: true,
      codexCardMessageId: true,
      codexCardDelivery: true,
      invocation: {
        select: {
          actorId: true,
          job: {
            select: {
              capabilityId: true,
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
      // Runner 已同时领取正文与更新权时，两者只能由同一份回执或原执行对账结算。
      OR: [{ nativeRun: { is: null } }, { finalReply: { not: 'CLAIMED' } }],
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
export class OfficeControlUnavailable extends LarkMessageAdmissionRejected {}

type LarkMessageIdentity = {
  authorized: AuthorizedInvocation;
  anchor: LarkAnchor;
  senderOpenId: string;
  chatType: 'p2p' | 'group';
};

async function readExistingLarkMessage(
  prisma: PrismaClient,
  input: LarkMessageIdentity,
) {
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
  return existing;
}

export function feedbackDigestContext(
  workspaceId: string,
  actorId: string,
  anchor: LarkAnchor,
) {
  return JSON.stringify([
    'feedback-content.v1',
    workspaceId,
    actorId,
    anchor.appId,
    anchor.tenantKey,
    anchor.chatId,
    anchor.messageId,
  ]);
}

// 首次受理只保存消息定位信息及加密摘要，重投沿用首次记录，不覆盖核验依据。
export async function recordLarkFeedback(
  prisma: PrismaClient,
  input: LarkMessageIdentity & {
    messageType: 'text' | 'post' | 'image' | 'file';
    feedbackContentDigest: string;
    cipher: LarkTokenCipher;
    canAccept: () => boolean;
  },
): Promise<void> {
  const { authorized, anchor, senderOpenId, canAccept } = input;
  const { workspaceId, actorId, conversationKey, sourceEventId } = authorized;
  const { appId, tenantKey, chatId, messageId } = anchor;
  if (
    authorized.source !== 'feishu' ||
    authorized.anchor !== 'message' ||
    input.chatType !== 'group' ||
    !/^[a-f0-9]{64}$/.test(input.feedbackContentDigest) ||
    sourceEventId !== `${appId}:${tenantKey}:${messageId}` ||
    conversationKey !== `feishu:${appId}:${tenantKey}:${chatId}:${messageId}`
  )
    throw new LarkMessageAdmissionRejected('Invalid feedback identity');

  try {
    await prisma.$transaction(async (tx) => {
      if (!canAccept()) return;
      const admission = await reserveLarkFeedback(tx, {
        workspaceId,
        appId,
        tenantKey,
        chatId,
        actorId,
        senderOpenId,
      });
      if (admission === 'denied') return;
      const accepted = admission === 'accepted';
      const recorded = await tx.invocation.create({
        data: {
          source: 'FEISHU',
          workspaceId,
          actorId,
          conversationKey,
          anchor: 'MESSAGE',
          // 统一请求要求非空说明，固定标签避免持久化未 @ 的群消息正文。
          instruction: 'Feishu feedback',
          sourceEventId,
          receivedAt: new Date(authorized.receivedAt),
          larkMessage: {
            create: {
              appId,
              tenantKey,
              chatId,
              messageId,
              senderOpenId,
              chatType: 'GROUP',
              kind: 'FEEDBACK',
              contextSource: 'FEEDBACK',
              feedbackContentDigestEncrypted: accepted
                ? input.cipher.encrypt(
                    input.feedbackContentDigest,
                    feedbackDigestContext(workspaceId, actorId, anchor),
                  )
                : null,
              processingState: accepted ? 'QUEUED' : 'RECORDED',
              acknowledgement: accepted ? 'PENDING' : 'SKIPPED',
              finalReply: accepted ? 'PENDING' : 'SKIPPED',
              notifications: {
                create: {
                  workspaceId,
                  kind: accepted ? 'FEEDBACK_CARD' : 'FEEDBACK_LIMIT',
                  version: '1',
                },
              },
            },
          },
        },
        select: { id: true },
      });
      await tx.auditEvent.create({
        data: {
          workspaceId,
          actorId,
          action: accepted ? 'lark.feedback_queued' : 'lark.feedback_limited',
          metadata: {
            invocationId: recorded.id,
            messageType: input.messageType,
          },
        },
      });
      if (!canAccept()) throw new Error('Ingress lease lost');
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    await readExistingLarkMessage(prisma, input);
  }
}

export async function createOrGetLarkMessage(
  prisma: PrismaClient,
  input: LarkMessageIdentity & {
    conversationEnabled?: boolean;
    mentions?: readonly LarkMention[];
    controlTarget?: { officeOnly: boolean; parentMessageId?: string };
    repositoryAnalysisEnabled?: boolean;
    githubAutomation?: 'reserve' | 'authorized';
    githubAutomationGroup?: boolean;
    codexFeishu?: { idempotencyKey: string; officePolicyHash: string };
    responder?: {
      native?: true;
      memberId: string;
      groupChatId: string;
      idempotencyKey: string;
      canAccept(): boolean;
    };
    chatReply?: {
      rootMessageId?: string;
      parentMessageId?: string;
      allowedGroupChatIds: readonly string[];
      codexPilot?: { memberId: string; groupChatId: string };
      analysisRepository?: AnalysisRepository;
      codeReply?: CodeReply;
      canAccept(): boolean;
    };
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
  const management = officeControl(input.authorized.instruction);
  const codex = input.codexFeishu;
  const officePolicyHash = codex?.officePolicyHash;
  const responder = input.responder;
  if (responder) {
    const { authorized, anchor, chatType } = input;
    const eventId = `${anchor.appId}:${anchor.tenantKey}:${anchor.messageId}`;
    const thread =
      chatType === 'p2p'
        ? 'direct'
        : (input.chatReply?.rootMessageId ?? anchor.messageId);
    if (
      codex ||
      control ||
      management ||
      analysisCommand ||
      attachmentCommand ||
      attachmentReferences.length ||
      (!responder.native && input.mentions?.length) ||
      input.githubAutomation ||
      authorized.anchor !== 'message' ||
      authorized.actorId !== responder.memberId ||
      (chatType === 'group' && responder.groupChatId !== anchor.chatId) ||
      authorized.sourceEventId !== eventId ||
      responder.idempotencyKey !== `feishu:message:${eventId}` ||
      authorized.conversationKey !==
        `feishu:${anchor.appId}:${anchor.tenantKey}:${anchor.chatId}:${thread}` ||
      !(responder.native
        ? codexFeishuNativeTextSchema.safeParse(authorized.instruction).success
        : isLarkResponderText(authorized.instruction))
    )
      throw new LarkMessageAdmissionRejected('INVALID_RESPONDER_ADMISSION');
    if (!responder.canAccept()) throw new Error('LARK_INGRESS_LEASE_LOST');
  }
  if (
    codex &&
    (typeof officePolicyHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(officePolicyHash) ||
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
    ? 'CODEX_FEISHU_OFFICE'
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
                  createAdmittedSnapshot(
                    codexFeishuOfficeCapabilityId,
                    'feishu',
                  ),
                ),
              },
            }
          : {}),
        larkMessage: {
          create: {
            ...input.anchor,
            senderOpenId: input.senderOpenId,
            chatType: input.chatType === 'p2p' ? 'P2P' : 'GROUP',
            ...(responder && {
              responderBinding: larkResponderBinding({
                ...input.authorized,
                responder: responder.native ? 'native' : true,
                anchor: input.anchor,
                senderOpenId: input.senderOpenId,
                chatType: input.chatType,
              }),
            }),
            ...(input.mentions?.length &&
              (kind === 'CHAT' || kind === 'CONVERSATION') && {
                mentions: larkMentions.parse(input.mentions),
              }),
            ...(input.chatReply && {
              officeReplyTo:
                input.chatReply.parentMessageId ??
                input.chatReply.rootMessageId,
            }),
            contextSource:
              officePolicyHash ??
              automationRoute ??
              (management &&
              input.chatType === 'p2p' &&
              !attachmentReferences.length
                ? 'OFFICE_MANAGEMENT'
                : undefined) ??
              (attachmentReferences.length || attachmentCommand
                ? 'ATTACHMENT_BOUND'
                : restrictLegacyPullRequest && !conversationProtocol
                  ? githubAutomationGroupContext
                  : 'UNCLASSIFIED'),
            ...(attachmentReferences.length && input.attachmentCipher
              ? {
                  inboundAttachments: {
                    create: inboundAttachmentData(
                      {
                        ...input.anchor,
                        workspaceId: input.authorized.workspaceId,
                        actorId: input.authorized.actorId,
                        cipher: input.attachmentCipher,
                      },
                      attachmentReferences,
                    ),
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
    if (
      kind === 'TASK_CONTROL' &&
      control?.scope === 'self' &&
      (control.action === 'status' || control.action === 'cancel')
    ) {
      return await prisma.$transaction(async (tx) => {
        const created = await tx.invocation.create(query);
        if (!created.larkMessage) throw new Error('Missing control message');
        const id = created.larkMessage.id;
        const restricted = !!(
          input.controlTarget?.officeOnly || control.officeOnly
        );
        const matched = await bindOfficeControl(
          tx,
          id,
          control,
          restricted,
          input.controlTarget?.parentMessageId,
        );
        if (restricted && !matched)
          throw new OfficeControlUnavailable('Office task unavailable');
        return {
          invocationId: created.id,
          larkMessageId: id,
          created: true,
          kind,
        };
      });
    }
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
    const bindNative = async (
      tx: Prisma.TransactionClient,
      messageId: string,
    ) => {
      if (!responder?.native) return;
      await recordNativeAdmission(tx, {
        workspaceId: input.authorized.workspaceId,
        appId: input.anchor.appId,
        tenantKey: input.anchor.tenantKey,
        actorId: input.authorized.actorId,
        senderOpenId: input.senderOpenId,
        chatType: input.chatType,
        messageId,
      });
    };
    const reply = input.chatReply;
    const pilot = reply?.codexPilot;
    const pilotScope =
      pilot &&
      (input.chatType === 'group'
        ? pilot.groupChatId === input.anchor.chatId
        : pilot.memberId === input.authorized.actorId);
    const ordinaryCandidate = isLarkSupplementCandidate(
      input.authorized.instruction,
      !pilotScope,
    );
    const analysisCandidate =
      !!reply?.analysisRepository &&
      isLarkSupplementCandidate(input.authorized.instruction);
    const codeReply = reply?.codeReply;
    const codeCandidate =
      codeReply &&
      (codeReply.link ||
        isLarkSupplementCandidate(input.authorized.instruction));
    // 办公任务常用「只看文档」等限定。资源类文字仍不得投给普通问答或远端执行器。
    const officeCandidate =
      !management &&
      !codeReply?.reserve &&
      !codeReply?.link &&
      (kind === 'CHAT' || kind === 'CONVERSATION') &&
      !/^(?:\/|确认|授权新增字段|建表状态|分析代码|分析仓库|按方案执行|执行吧)/u.test(
        input.authorized.instruction.trim(),
      );
    if (
      reply &&
      (kind === 'CHAT' ||
        kind === 'CONVERSATION' ||
        (kind === 'GITHUB_AUTOMATION' &&
          input.githubAutomation === 'reserve' &&
          codeReply?.reserve)) &&
      (ordinaryCandidate ||
        analysisCandidate ||
        codeCandidate ||
        officeCandidate)
    ) {
      return await prisma.$transaction(
        async (tx): Promise<PersistedLarkMessage> => {
          // 并发补充须先串行，再分配入站序号，避免先提交的高序号跨模型步骤超车。
          await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(
            hashtext(${input.authorized.workspaceId}), hashtext(${input.authorized.conversationKey})
          )`;
          // 先用固定说明为不合规的云端候选消息占位，避免拒收后数据库仍留有原文。
          const detail = codeReply?.link;
          const instruction =
            detail && detail !== 'invalid'
              ? detail.instruction
              : input.authorized.instruction;
          const safeText =
            codexFeishuSupplementTextSchema.safeParse(instruction).success &&
            (!detail || isLarkSupplementCandidate(instruction));
          const storeText =
            !detail &&
            safeText &&
            ((!reply.analysisRepository && !codeReply) ||
              isSafeAnalysisQuestion(instruction));
          const created = await tx.invocation.create(
            storeText || codeReply?.reserve
              ? query
              : {
                  ...query,
                  data: {
                    ...query.data,
                    instruction: 'Feishu supplement not included',
                  },
                },
          );
          if (!created.larkMessage)
            throw new Error('Lark message creation was not returned');
          const ids = {
            invocationId: created.id,
            larkMessageId: created.larkMessage.id,
          };
          const supplement = await admitLarkChatSupplement(tx, {
            ...ids,
            ...input.anchor,
            instruction,
            safeText,
            officeText: officeCandidate,
            officeOnly:
              !ordinaryCandidate && !analysisCandidate && !codeCandidate,
            codeReply: codeReply && {
              ...codeReply,
              only: !!detail || (!ordinaryCandidate && !analysisCandidate),
            },
            codexPilot: reply.codexPilot,
            analysisRepository: reply.analysisRepository,
            analysisOnly: !ordinaryCandidate,
            workspaceId: input.authorized.workspaceId,
            actorId: input.authorized.actorId,
            conversationKey: input.authorized.conversationKey,
            senderOpenId: input.senderOpenId,
            chatType: input.chatType,
            rootMessageId: reply.rootMessageId,
            parentMessageId: reply.parentMessageId,
            allowedGroupChatIds: reply.allowedGroupChatIds,
          });
          if (
            !storeText &&
            supplement !== 'NOT_INCLUDED' &&
            (!codeReply?.reserve || supplement === 'PENDING')
          )
            await tx.invocation.update({
              where: {
                id: created.id,
                workspaceId: input.authorized.workspaceId,
                actorId: input.authorized.actorId,
              },
              data: {
                instruction:
                  supplement === 'PENDING'
                    ? instruction
                    : input.authorized.instruction,
              },
            });
          if (!supplement) await bindNative(tx, ids.larkMessageId);
          if (!reply.canAccept()) throw new Error('LARK_INGRESS_LEASE_LOST');
          return {
            ...ids,
            kind: supplement ? 'SUPPLEMENT' : kind,
            created: true,
          };
        },
        { isolationLevel: 'ReadCommitted' },
      );
    }
    const invocation = responder
      ? await prisma.$transaction(async (tx) => {
          const created = await tx.invocation.create(query);
          if (!created.larkMessage)
            throw new Error('Missing responder message');
          await bindNative(tx, created.larkMessage.id);
          if (!responder.canAccept())
            throw new Error('LARK_INGRESS_LEASE_LOST');
          return created;
        })
      : await prisma.invocation.create(query);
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

    const existing = await readExistingLarkMessage(prisma, input);
    const job = existing.invocation.job;
    if (
      (existing.kind === 'CODEX_FEISHU_QA' &&
        job?.capabilityId !== codexFeishuNativeCapabilityId &&
        !isFeishuQuestionCapability(job?.capabilityId)) ||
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
      ...(input.kind === 'finalReply' && {
        contextSource: { not: officeReadSource },
        nativeRun: { is: null },
      }),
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
      ...(input.kind === 'finalReply' && {
        contextSource: { not: officeReadSource },
        nativeRun: { is: null },
      }),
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
  mentions?: LarkMention[];
  invocationId: string;
  workspaceId: string;
  actorId: string;
  senderOpenId: string;
  instruction: string;
  receivedAt: Date;
  conversationProtocol: boolean;
  legacyPullRequestAllowed: boolean;
  conversationKey: string;
  chatType: 'p2p' | 'group';
  anchor: LarkAnchor;
  officeRead?: boolean;
  responder?: true | 'native';
} & (
  | { kind: 'FEEDBACK'; feedbackContentDigestEncrypted: string | null }
  | { kind: Exclude<LarkMessageKind, 'FEEDBACK'> }
);

export async function claimNextLarkMessage(
  prisma: PrismaClient,
  input: {
    appId: string;
    tenantKey: string;
    workspaceId: string;
    feedbackEnabled?: boolean;
    officeManagement?: boolean;
  },
): Promise<ClaimedLarkMessage | null> {
  const eligible = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT message."id"
    FROM "LarkMessage" AS message
    JOIN "Invocation" AS invocation ON invocation."id" = message."invocationId"
    WHERE message."appId" = ${input.appId}
      AND message."tenantKey" = ${input.tenantKey}
      AND (
        (message."kind" IN ('CHAT', 'CONVERSATION', 'REPOSITORY_ANALYSIS') AND message."contextSource" <> 'FEEDBACK')
        OR (${input.feedbackEnabled === true} AND message."kind" = 'FEEDBACK' AND message."contextSource" = 'FEEDBACK' AND EXISTS (
          SELECT 1 FROM "LarkNotification" n WHERE n."messageId" = message."id"
            AND n."workspaceId" = invocation."workspaceId" AND n."kind" = 'FEEDBACK_CARD'
            AND n."version" = '1' AND n."state" = 'SENT' AND n."providerMessageId" IS NOT NULL
        ))
      )
      AND message."processingState" = 'QUEUED'::"LarkProcessingState"
      AND invocation."workspaceId" = ${input.workspaceId}
      AND (${input.officeManagement === undefined} OR (message."contextSource"='OFFICE_MANAGEMENT')=${input.officeManagement === true})
      AND (message."contextSource"='OFFICE_MANAGEMENT' OR NOT EXISTS (
        SELECT 1
        FROM "LarkMessage" AS prior
        JOIN "Invocation" AS prior_invocation ON prior_invocation."id" = prior."invocationId"
        WHERE prior."appId" = message."appId"
          AND prior."tenantKey" = message."tenantKey"
          AND prior_invocation."workspaceId" = invocation."workspaceId"
          AND prior_invocation."conversationKey" = invocation."conversationKey"
          AND prior."contextSource" <> 'OFFICE_MANAGEMENT'
          AND (prior."kind" IN ('CHAT', 'PLAN_EXECUTION', 'CONVERSATION', 'REPOSITORY_ANALYSIS', 'ATTACHMENT', 'ARTIFACT_CONTROL', 'FEEDBACK')
              OR (prior."kind"='GITHUB_AUTOMATION' AND prior."processingState"='WAITING_PR'
                AND EXISTS (SELECT 1 FROM "GitHubAutomationRequest" r JOIN "Job" j ON j."invocationId"=r."invocationId"
                  WHERE r."larkMessageId"=prior.id AND r."invocationId"=prior."invocationId" AND r."developmentBaseSha" IS NOT NULL)))
          AND prior."processingState" IN (
            'QUEUED'::"LarkProcessingState",
            'CLAIMED'::"LarkProcessingState",
            'WAITING_PR'::"LarkProcessingState",
            'WAITING_ANALYSIS'::"LarkProcessingState"
          )
          AND (
            (COALESCE(prior."officeQueuedAt", prior."createdAt"), prior."id")
             < (COALESCE(message."officeQueuedAt", message."createdAt"), message."id")
            OR (message."officeQueuedAt" IS NOT NULL AND prior.id <> message.id AND prior."processingState" <> 'QUEUED')
          )
      ))
    ORDER BY COALESCE(message."officeQueuedAt", message."createdAt"), message."id"
    LIMIT 1
  `;
  const candidateId = eligible[0]?.id;
  if (!candidateId) return null;
  const candidate = await prisma.larkMessage.findUnique({
    where: { id: candidateId },
    include: {
      nativeRun: { select: { messageId: true } },
      invocation: {
        select: {
          workspaceId: true,
          actorId: true,
          instruction: true,
          receivedAt: true,
          conversationKey: true,
        },
      },
    },
  });
  if (
    !candidate ||
    candidate.appId !== input.appId ||
    candidate.tenantKey !== input.tenantKey ||
    candidate.invocation.workspaceId !== input.workspaceId ||
    candidate.processingState !== 'QUEUED' ||
    !['CHAT', 'CONVERSATION', 'REPOSITORY_ANALYSIS', 'FEEDBACK'].includes(
      candidate.kind,
    ) ||
    (candidate.kind === 'FEEDBACK' &&
      (!input.feedbackEnabled || candidate.contextSource !== 'FEEDBACK')) ||
    (candidate.kind !== 'FEEDBACK' && candidate.contextSource === 'FEEDBACK')
  )
    return null;

  const claimed = await prisma.larkMessage.updateMany({
    where: {
      id: candidate.id,
      appId: input.appId,
      tenantKey: input.tenantKey,
      processingState: 'QUEUED',
      kind: candidate.kind,
      contextSource: candidate.contextSource,
      responderBinding: candidate.responderBinding,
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
      data: {
        processingState: 'FAILED',
        processingFinishedAt: new Date(),
        ...(candidate.responderBinding && {
          acknowledgement: 'SKIPPED',
          finalReply: 'SKIPPED',
        }),
      },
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
    ...(candidate.mentions != null && {
      mentions: larkMentions.parse(candidate.mentions),
    }),
    ...(candidate.kind === 'FEEDBACK'
      ? {
          kind: candidate.kind,
          feedbackContentDigestEncrypted:
            candidate.feedbackContentDigestEncrypted,
        }
      : { kind: candidate.kind }),
    receivedAt: candidate.invocation.receivedAt,
    conversationProtocol:
      candidate.kind === 'CONVERSATION' &&
      candidate.contextSource !== githubAutomationGroupContext,
    legacyPullRequestAllowed: candidate.kind === 'CHAT',
    ...(candidate.responderBinding !== null && {
      responder: candidate.nativeRun ? 'native' : true,
    }),
    ...(candidate.contextSource === officeReadSource && { officeRead: true }),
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
      | 'FEEDBACK'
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
            | 'FEEDBACK'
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
  return prisma.$transaction(
    async (tx) => {
      const stale = await tx.larkMessage.updateManyAndReturn({
        where: {
          appId: input.appId,
          tenantKey: input.tenantKey,
          invocation: { workspaceId: input.workspaceId },
          kind: input.kind,
          processingState: 'CLAIMED',
          officeRun: { is: null },
          processingStartedAt: { lt: input.before },
        },
        data: {
          processingState: 'UNKNOWN',
          processingFinishedAt: new Date(),
          acceptingSupplements: null,
        },
        select: {
          id: true,
          kind: true,
          contextSource: true,
          responderBinding: true,
        },
      });
      const responders = stale.filter((m) => m.responderBinding);
      if (responders.length) {
        const abandoned = {
          id: { in: responders.map((m) => m.id) },
          processingState: 'UNKNOWN' as const,
          invocation: { workspaceId: input.workspaceId },
        };
        await tx.larkMessage.updateMany({
          where: { ...abandoned, acknowledgement: 'PENDING' },
          data: { acknowledgement: 'SKIPPED' },
        });
        // 未派发的原生请求没有 Runner 可交付。保持处理结果未知，但不能交回本机补发。
        await tx.larkMessage.updateMany({
          where: {
            ...abandoned,
            nativeRun: { isNot: null },
            finalReply: 'PENDING',
          },
          data: { finalReply: 'SKIPPED' },
        });
      }
      const office = stale.filter((m) => m.contextSource === officeReadSource);
      if (office.length) {
        const stopped = await tx.larkMessage.updateManyAndReturn({
          where: {
            id: { in: office.map((m) => m.id) },
            invocation: { workspaceId: input.workspaceId },
            appId: input.appId,
            tenantKey: input.tenantKey,
            contextSource: officeReadSource,
            processingState: 'UNKNOWN',
            finalReply: 'PENDING',
            officeRun: { is: null },
          },
          data: { finalReply: 'SKIPPED' },
          select: {
            id: true,
            invocationId: true,
            invocation: { select: { actorId: true } },
          },
        });
        await recordOfficeAdmissionStops(
          tx,
          input.workspaceId,
          stopped,
          'HANDOFF_UNKNOWN',
        );
      }
      await settleLarkChatSupplements(
        tx,
        input.workspaceId,
        stale
          .filter(({ kind }) => kind === 'CHAT' || kind === 'CONVERSATION')
          .map(({ id }) => id),
      );
      return stale.length;
    },
    { isolationLevel: 'ReadCommitted' },
  );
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
      | 'FEEDBACK'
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
            | 'FEEDBACK'
            | 'CODEX_FEISHU_QA'
            | 'CODEX_FEISHU_OFFICE'
            | 'SUPPLEMENT'
            | 'GITHUB_AUTOMATION'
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
        officeRun: { is: null },
        nativeRun: { is: null },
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
  await prisma.$transaction(
    async (tx) => {
      const [updated] = await tx.larkMessage.updateManyAndReturn({
        where: {
          id: input.id,
          processingState: 'CLAIMED',
          contextSource: { not: officeReadSource },
          invocation: { workspaceId: input.workspaceId },
        },
        data: {
          acceptingSupplements: null,
          processingState: input.state,
          finalText: input.finalText,
          processingFinishedAt: ['WAITING_PR', 'WAITING_ANALYSIS'].includes(
            input.state,
          )
            ? null
            : new Date(),
        },
        select: { kind: true },
      });
      if (!updated) throw new Error('Lark processing claim was lost');
      if (updated.kind === 'CHAT' || updated.kind === 'CONVERSATION')
        await settleLarkChatSupplements(tx, input.workspaceId, [input.id]);
    },
    { isolationLevel: 'ReadCommitted' },
  );
}
