import {
  codexFeishuOfficeCapabilityId,
  codexFeishuPilotTextSchema,
  isFeishuQuestionCapability,
  isNativeCapability,
  officeReadSource,
} from '@deepauto/contracts';
import {
  admittedDevelopmentMessage,
  analysisAAD,
  authorizeLarkFeedback,
  type ClaimedLarkMessage,
  type ConversationConfiguration,
  claimLarkCodexCard,
  claimLarkDelivery,
  claimNextLarkMessage,
  claimRepositoryAnalysisReceipt,
  expireOfficeReads,
  finishLarkCodexCard,
  finishLarkDelivery,
  finishLarkProcessing,
  finishRepositoryAnalysisReceipt,
  type LarkCodexCardStage,
  larkCodexMessageWhere,
  listPendingLarkCodexCards,
  markStaleLarkCodexCardsUnknown,
  markStaleLarkDeliveriesUnknown,
  markStaleLarkMessagesUnknown,
  type PrismaClient,
  readLarkOfficeWriteReply,
  stopFailedOfficeRead,
  terminalLarkCodexJobs,
} from '@deepauto/db';
import { createFeishuClient, type FeishuClient } from '@deepauto/lark';
import {
  type LarkChatConfiguration,
  runLarkChatAgent,
} from './lark-chat-agent';
import {
  deliverNextFeedbackNotice,
  waitForAcknowledgement,
  waitForLarkDelivery,
} from './lark-delivery';
import {
  type FeedbackConfiguration,
  type FeedbackReceipt,
  feedbackFailure,
  feedbackReportCard,
  feedbackUnknown,
  investigateFeedback,
  storedFeedbackCard,
} from './lark-feedback-investigation';
import { codeTaskFailure } from './lark-feedback-run';
import { deliverOfficeNotices } from './lark-office-notice';
import { processOfficeMessage } from './lark-office-runtime';
import { selectCodexFeishuReaction, selectLarkReaction } from './lark-reaction';
import { processLarkResponder } from './lark-responder';

export { deliverNextFeedbackNotice } from './lark-delivery';
export type LarkChatRuntime = { close(): Promise<void> };
type LarkDeliveryConfiguration = {
  allowedGroupChatIds?: readonly string[];
  appId: string;
  appSecret: string;
  tenantKey: string;
  workspaceId: string;
  cipher: LarkChatConfiguration['cipher'];
  conversation?: ConversationConfiguration;
};

export type LarkChatFailureCategory =
  | 'workspace_mismatch'
  | 'oauth'
  | 'lark_data'
  | 'model_configuration'
  | 'timeout'
  | 'unexpected';

export type LarkChatRuntimeDependencies = {
  createFeishuClient: typeof createFeishuClient;
  claimRepositoryAnalysisReceipt: typeof claimRepositoryAnalysisReceipt;
  finishRepositoryAnalysisReceipt: typeof finishRepositoryAnalysisReceipt;
  claimLarkDelivery: typeof claimLarkDelivery;
  claimNextLarkMessage: typeof claimNextLarkMessage;
  finishLarkDelivery: typeof finishLarkDelivery;
  finishLarkProcessing: typeof finishLarkProcessing;
  markStaleLarkDeliveriesUnknown: typeof markStaleLarkDeliveriesUnknown;
  markStaleLarkMessagesUnknown: typeof markStaleLarkMessagesUnknown;
  runLarkChatAgent: typeof runLarkChatAgent;
};

const defaultDependencies: LarkChatRuntimeDependencies = {
  createFeishuClient,
  claimRepositoryAnalysisReceipt,
  finishRepositoryAnalysisReceipt,
  claimLarkDelivery,
  claimNextLarkMessage,
  finishLarkDelivery,
  finishLarkProcessing,
  markStaleLarkDeliveriesUnknown,
  markStaleLarkMessagesUnknown,
  runLarkChatAgent,
};

const codexCards = {
  QUEUED: { title: '已排队', text: '等待 Codex Runner 领取。', status: 'info' },
  RUNNING: {
    title: '运行中',
    text: 'Codex Runner 已领取任务。',
    status: 'info',
  },
  COMPLETED: { title: '完成', text: '回答将发回此会话。', status: 'success' },
  CANCELLED: { title: '已取消', text: '任务已停止。', status: 'info' },
  FAILED: { title: '失败', text: '本次 Codex 问答未能完成。', status: 'error' },
  TIMED_OUT: {
    title: '超时',
    text: '等待 Codex 执行结果超时。',
    status: 'warning',
  },
} as const satisfies Record<
  LarkCodexCardStage,
  Parameters<FeishuClient['replyStatusCard']>[1]
>;

export function larkChatFailureCategory(
  error: unknown,
): LarkChatFailureCategory {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Lark workspace mismatch') return 'workspace_mismatch';
  if (message.startsWith('Lark OAuth ')) return 'oauth';
  if (message.startsWith('Lark bot authorization')) return 'lark_data';
  if (message.startsWith('Lark data ')) return 'lark_data';
  if (message === 'Codex Responses URL is invalid') {
    return 'model_configuration';
  }
  if (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  ) {
    return 'timeout';
  }
  return 'unexpected';
}

export function startLarkChatRuntime(
  prisma: PrismaClient,
  configuration: (LarkChatConfiguration | LarkDeliveryConfiguration) & {
    repository: string;
    feedback?: FeedbackConfiguration;
    reactionPilotChatId?: string;
    codexReceipts?: { reactionApiKey?: string };
  },
  preparedClient?: FeishuClient,
  dependencies: LarkChatRuntimeDependencies = defaultDependencies,
): LarkChatRuntime {
  const client =
    preparedClient ?? dependencies.createFeishuClient(configuration);
  let stopped = false;
  let active: Promise<void> | undefined;
  let queuedActive: Promise<void> | undefined;
  const reactionPilotChatId = configuration.reactionPilotChatId;
  const codexReceipts = configuration.codexReceipts;
  const feedback = configuration.feedback;
  const codexWhere = larkCodexMessageWhere(configuration);
  const acknowledgements = new Map<string, Promise<void>>();

  function replyContext(workspaceId: string, invocationId: string): string {
    return `lark-reply:${workspaceId}:${invocationId}`;
  }

  function protectReply(
    workspaceId: string,
    invocationId: string,
    text: string,
  ): string {
    return configuration.cipher.encrypt(
      text.slice(0, 3_500),
      replyContext(workspaceId, invocationId),
    );
  }

  function openReply(
    workspaceId: string,
    invocationId: string,
    ciphertext: string,
  ): string {
    return configuration.cipher.decrypt(
      ciphertext,
      replyContext(workspaceId, invocationId),
    );
  }

  async function deliveryMessage(
    invocationId: string,
    workspaceId: string,
    receipt: 'acknowledgement' | 'finalReply',
  ) {
    const message = await prisma.larkMessage.findFirst({
      where: {
        invocationId,
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        invocation: { workspaceId },
      },
      select: {
        senderOpenId: true,
        responderBinding: true,
        kind: true,
        chatType: true,
        chatId: true,
        invocation: { select: { actorId: true, repositoryId: true } },
      },
    });
    if (!message) return;
    const member = await prisma.workspaceMember.findFirst({
      where: {
        id: message.invocation.actorId,
        workspaceId,
        larkOpenId: message.senderOpenId,
        active: true,
      },
      select: { id: true },
    });
    if (
      (message.kind === 'SUPPLEMENT' || message.responderBinding) &&
      (!member ||
        (message.chatType === 'GROUP' &&
          !configuration.allowedGroupChatIds?.includes(message.chatId)))
    ) {
      await prisma.larkMessage.updateMany({
        where: {
          invocationId,
          appId: configuration.appId,
          tenantKey: configuration.tenantKey,
          invocation: { workspaceId },
          kind: message.kind,
          [receipt]: 'PENDING',
        },
        data: { [receipt]: 'SKIPPED' },
      });
      return;
    }
    return member ? message : undefined;
  }

  async function deliver(
    invocationId: string,
    workspaceId: string,
    text: string,
  ): Promise<void> {
    const message = await deliveryMessage(
      invocationId,
      workspaceId,
      'finalReply',
    );
    if (!message) return;
    if (
      message.kind === 'REPOSITORY_ANALYSIS' ||
      message.kind === 'GITHUB_AUTOMATION' ||
      message.kind === 'PLAN_EXECUTION' ||
      (message.kind === 'CHAT' && message.invocation.repositoryId)
    ) {
      if (
        message.chatType === 'GROUP' &&
        !configuration.allowedGroupChatIds?.includes(message.chatId)
      )
        return;
      if (
        message.invocation.repositoryId &&
        !(await prisma.workspaceRepository.findFirst({
          where: {
            workspaceId,
            providerRepositoryId: message.invocation.repositoryId,
            enabled: true,
          },
          select: { id: true },
        }))
      )
        return;
    }
    const anchor = await dependencies.claimLarkDelivery(prisma, {
      workspaceId,
      invocationId,
      kind: 'finalReply',
    });
    if (!anchor) return;
    let replyMessageId: string | undefined;
    try {
      const reply = client.reply(
        anchor,
        text.slice(0, 3_500),
        `lark-final:${invocationId}`,
      );
      replyMessageId =
        message.kind === 'CODEX_FEISHU_QA' ||
        message.kind === 'CODEX_FEISHU_OFFICE'
          ? await waitForLarkDelivery(reply)
          : await reply;
    } finally {
      await dependencies.finishLarkDelivery(prisma, {
        workspaceId,
        invocationId,
        kind: 'finalReply',
        sent: Boolean(replyMessageId),
        replyMessageId,
      });
    }
  }

  function acknowledge(
    invocationId: string,
    workspaceId: string,
  ): Promise<void> {
    const current = acknowledgements.get(invocationId);
    if (current) return current;
    const pending = sendAcknowledgement(invocationId, workspaceId).finally(() =>
      acknowledgements.delete(invocationId),
    );
    acknowledgements.set(invocationId, pending);
    return pending;
  }

  async function sendAcknowledgement(
    invocationId: string,
    workspaceId: string,
  ): Promise<void> {
    const message = await deliveryMessage(
      invocationId,
      workspaceId,
      'acknowledgement',
    );
    if (!message) return;
    const isFeishuCodex = message.kind === 'CODEX_FEISHU_QA';
    const isOffice = message.kind === 'CODEX_FEISHU_OFFICE';
    const useDynamicReaction =
      !!reactionPilotChatId &&
      message.chatType === 'GROUP' &&
      message.chatId === reactionPilotChatId &&
      configuration.allowedGroupChatIds?.includes(message.chatId) &&
      (message.kind === 'CHAT' ||
        message.kind === 'CONVERSATION' ||
        message.kind === 'SUPPLEMENT');
    const anchor = await dependencies.claimLarkDelivery(prisma, {
      workspaceId,
      invocationId,
      kind: 'acknowledgement',
    });
    if (!anchor) return;
    let sent = false;
    try {
      if (useDynamicReaction || isFeishuCodex || isOffice) {
        const invocation = await prisma.invocation.findFirst({
          where: {
            id: invocationId,
            workspaceId,
            actorId: message.invocation.actorId,
          },
          select: { instruction: true },
        });
        if (!invocation) return;
        const pilotText = isFeishuCodex
          ? codexFeishuPilotTextSchema.safeParse(invocation.instruction)
          : undefined;
        const emoji = pilotText?.success
          ? await selectCodexFeishuReaction(
              pilotText.data,
              codexReceipts?.reactionApiKey,
            )
          : selectLarkReaction(invocation.instruction);
        sent = await waitForAcknowledgement(client.react(anchor, emoji));
      } else {
        await client.react(anchor);
        sent = true;
      }
    } finally {
      await dependencies.finishLarkDelivery(prisma, {
        workspaceId,
        invocationId,
        kind: 'acknowledgement',
        sent,
      });
    }
  }

  async function deliverAnalysisReceipts(): Promise<void> {
    const receipt = await dependencies.claimRepositoryAnalysisReceipt(
      prisma,
      configuration,
    );
    if (!receipt) return;
    let sent = false;
    try {
      await client.reply(
        receipt.anchor,
        receipt.text,
        `lark-analysis-accepted:${receipt.publicId}`,
      );
      sent = true;
    } finally {
      await dependencies.finishRepositoryAnalysisReceipt(
        prisma,
        configuration,
        receipt.publicId,
        sent,
      );
    }
  }

  async function processAcknowledgements(): Promise<void> {
    await deliverAnalysisReceipts();
    const messages = await prisma.larkMessage.findMany({
      where: {
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        acknowledgement: 'PENDING',
        responderBinding: null,
        contextSource: { not: 'FEEDBACK' },
        kind: {
          in: [
            'CHAT',
            'CONVERSATION',
            'PLAN_EXECUTION',
            'REPOSITORY_ANALYSIS',
            'SUPPLEMENT',
          ],
        },
        invocation: { workspaceId: configuration.workspaceId },
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select: {
        invocationId: true,
        invocation: { select: { workspaceId: true } },
      },
    });
    for (const message of messages) {
      await acknowledge(message.invocationId, message.invocation.workspaceId);
    }
  }

  async function canDeliverCodexReceipt(
    message: {
      id: string;
      chatType: 'GROUP' | 'P2P';
      chatId: string;
      senderOpenId: string;
      invocation: { actorId: string };
    },
    kind: 'acknowledgement' | 'finalReply' | 'codexCardDelivery',
  ): Promise<boolean> {
    const member = await prisma.workspaceMember.findFirst({
      where: {
        id: message.invocation.actorId,
        workspaceId: configuration.workspaceId,
        larkOpenId: message.senderOpenId,
        active: true,
      },
      select: { id: true },
    });
    if (
      member &&
      (message.chatType === 'P2P' ||
        configuration.allowedGroupChatIds?.includes(message.chatId))
    )
      return true;
    await prisma.larkMessage.updateMany({
      where: {
        ...codexWhere,
        id: message.id,
        [kind]:
          kind === 'codexCardDelivery'
            ? { in: ['PENDING', 'SENT'] }
            : 'PENDING',
      },
      data: { [kind]: 'SKIPPED' },
    });
    return false;
  }

  async function processCodexAcknowledgements(): Promise<void> {
    const messages = await prisma.larkMessage.findMany({
      where: { ...codexWhere, acknowledgement: 'PENDING' },
      orderBy: { ingressSequence: 'asc' },
      take: 20,
      select: {
        id: true,
        invocationId: true,
        chatId: true,
        chatType: true,
        senderOpenId: true,
        invocation: { select: { actorId: true } },
      },
    });
    await Promise.allSettled(
      messages.map(async (message) => {
        if (await canDeliverCodexReceipt(message, 'acknowledgement'))
          await acknowledge(message.invocationId, configuration.workspaceId);
      }),
    );
  }

  async function processCodexCards(): Promise<void> {
    const messages = await listPendingLarkCodexCards(prisma, configuration);
    await Promise.allSettled(
      messages.map(async (message) => {
        const job = message.invocation.job;
        if (
          !job ||
          !(await canDeliverCodexReceipt(message, 'codexCardDelivery'))
        )
          return;
        const status = job.attempts[0]?.execution?.status;
        const native = isNativeCapability(job.capabilityId);
        // 原生执行可在首次领取或终态时直接发出当前阶段。旧问答仍由 Worker 先发排队卡再更新。
        const queued =
          message.codexCardDelivery === 'PENDING' &&
          (!native ||
            (job.status === 'RUNNING' && !message.nativeRun?.workflowSha));
        const stage: LarkCodexCardStage = queued
          ? 'QUEUED'
          : job.status === 'FAILED' && status === 'TIMED_OUT'
            ? 'TIMED_OUT'
            : job.status;
        const claimedAt = await claimLarkCodexCard(
          prisma,
          configuration,
          message,
        );
        if (!claimedAt) return;
        let messageId: string | undefined;
        try {
          const lastWrite = message.invocation.larkToolOperations[0];
          const writeNotice =
            lastWrite && job.status !== 'RUNNING'
              ? lastWrite.state === 'UNKNOWN'
                ? '有写入结果尚未核实，请先核对原目标，避免重复提交。'
                : '已发出的操作不会自动撤销，请核对原目标。'
              : '';
          const card = native
            ? {
                ...codexCards[stage],
                text:
                  (message.finalReply === 'UNKNOWN'
                    ? '回复送达状态未确认，请核对原会话。'
                    : {
                        QUEUED: '已接收，正在准备云端执行。',
                        RUNNING: '云端已领取任务，正在执行。',
                        COMPLETED: '本次云端执行已完成。',
                        CANCELLED: '本次任务已取消。',
                        TIMED_OUT: '等待云端执行结果超时。',
                        FAILED: '本次云端执行未能完成。',
                      }[stage]) + writeNotice,
              }
            : message.kind === 'CODEX_FEISHU_OFFICE' &&
                (stage === 'COMPLETED' || stage === 'FAILED')
              ? {
                  ...codexCards[stage],
                  text:
                    stage === 'COMPLETED'
                      ? '办公操作结果将发回此会话。'
                      : '本次办公请求未能完成。',
                }
              : codexCards[stage];
          const existing = message.codexCardMessageId;
          const send = existing
            ? client
                .updateStatusCard({ ...message, messageId: existing }, card)
                .then(() => existing)
            : client.replyStatusCard(
                message,
                card,
                `lark-codex-card:${message.invocationId}`,
              );
          messageId = await waitForLarkDelivery(send);
        } finally {
          await finishLarkCodexCard(prisma, configuration, {
            id: message.id,
            claimedAt,
            stage,
            messageId,
          });
        }
      }),
    );
  }

  async function processCodexFinals(): Promise<void> {
    const messages = await prisma.larkMessage.findMany({
      where: {
        ...codexWhere,
        nativeRun: { is: null },
        finalReply: 'PENDING',
        invocation: {
          ...codexWhere.invocation,
          job: { is: terminalLarkCodexJobs() },
          // External cancellation or expiry can settle the job while a
          // provider request that already acquired its write claim finishes.
          // Allow its durable receipt to arrive before claiming the final reply.
          NOT: {
            larkToolOperations: {
              some: {
                state: 'CLAIMED',
                createdAt: { gt: new Date(Date.now() - 4 * 60_000) },
              },
            },
          },
        },
      },
      orderBy: { ingressSequence: 'asc' },
      take: 20,
      select: {
        id: true,
        kind: true,
        invocationId: true,
        chatId: true,
        chatType: true,
        senderOpenId: true,
        invocation: {
          select: {
            actorId: true,
            job: {
              select: {
                attempts: {
                  orderBy: { number: 'desc' },
                  take: 1,
                  select: {
                    execution: {
                      select: {
                        capabilityId: true,
                        status: true,
                        answerText: true,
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
    await Promise.allSettled(
      messages.map(async (message) => {
        if (!(await canDeliverCodexReceipt(message, 'finalReply'))) return;
        const execution = message.invocation.job?.attempts[0]?.execution;
        if (message.kind === 'CODEX_FEISHU_OFFICE') {
          const writeReceipt = await readLarkOfficeWriteReply(prisma, {
            ...configuration,
            invocationId: message.invocationId,
          }).catch(() => '办公回执暂时不可读取，请核对目标飞书资源。');
          const text =
            writeReceipt ??
            (execution?.capabilityId === codexFeishuOfficeCapabilityId
              ? execution.answerText
              : undefined) ??
            (execution?.status === 'TIMED_OUT'
              ? '本次办公请求超时。'
              : '本次办公请求未能完成。');
          await deliver(message.invocationId, configuration.workspaceId, text);
          return;
        }
        const text =
          execution?.status === 'COMPLETED' &&
          isFeishuQuestionCapability(execution.capabilityId)
            ? execution.answerText
            : execution?.status === 'TIMED_OUT'
              ? '本次 Codex 问答超时。'
              : '本次 Codex 问答未能完成。';
        await deliver(
          message.invocationId,
          configuration.workspaceId,
          text ?? '本次问答未收到可交付的回答。',
        );
      }),
    );
  }

  async function processFeedback(
    message: ClaimedLarkMessage,
    config: FeedbackConfiguration,
  ) {
    let receipt: FeedbackReceipt;
    let state: 'COMPLETED' | 'FAILED' | 'UNKNOWN';
    try {
      const result = await investigateFeedback(prisma, config, message);
      if ('waitingAnalysis' in result) return;
      receipt = result;
      state = result.card.status === 'error' ? 'FAILED' : 'COMPLETED';
    } catch (error) {
      await prisma.auditEvent.create({
        data: {
          workspaceId: message.workspaceId,
          actorId: message.actorId,
          action: 'lark.feedback_processing_unknown',
          metadata: {
            invocationId: message.invocationId,
            category: larkChatFailureCategory(error),
          },
        },
      });
      state = 'UNKNOWN';
      receipt = { card: feedbackUnknown };
    }
    await dependencies.finishLarkProcessing(prisma, {
      id: message.id,
      workspaceId: message.workspaceId,
      state,
      finalText: config.cipher.encrypt(
        JSON.stringify(receipt.run || receipt.base ? receipt : receipt.card),
        replyContext(message.workspaceId, message.invocationId),
      ),
    });
  }

  async function deliverFeedbackResults(config: FeedbackConfiguration) {
    // 远端任务和等待状态在同一事务提交。先结算处理状态，再领取唯一终态回执。
    for (const completed of [true, false]) {
      await prisma.larkMessage.updateMany({
        where: {
          appId: config.appId,
          tenantKey: config.tenantKey,
          kind: 'REPOSITORY_ANALYSIS',
          contextSource: 'FEEDBACK',
          processingState: 'WAITING_ANALYSIS',
          invocation: {
            workspaceId: config.workspaceId,
            source: 'FEISHU',
            job: {
              capabilityId: 'repository.analyze.v1',
              status: completed ? 'COMPLETED' : { in: ['CANCELLED', 'FAILED'] },
              repositoryAnalysis: {
                is: { feedbackAuthorizationId: { not: null } },
              },
            },
          },
          notifications: {
            none: {
              kind: 'FEEDBACK_CARD',
              version: '2',
              state: { in: ['PENDING', 'CLAIMED'] },
            },
          },
        },
        data: {
          processingState: completed ? 'COMPLETED' : 'FAILED',
          processingFinishedAt: new Date(),
        },
      });
    }
    const messages = await prisma.larkMessage.findMany({
      where: {
        appId: config.appId,
        tenantKey: config.tenantKey,
        contextSource: 'FEEDBACK',
        invocation: { source: 'FEISHU', workspaceId: config.workspaceId },
        finalReply: 'PENDING',
        processingState: { in: ['COMPLETED', 'FAILED', 'UNKNOWN'] },
      },
      orderBy: { ingressSequence: 'asc' },
      take: 10,
      select: {
        id: true,
        kind: true,
        invocationId: true,
        processingState: true,
        finalText: true,
        notifications: {
          where: {
            workspaceId: config.workspaceId,
            kind: 'FEEDBACK_CARD',
            version: '1',
            state: 'SENT',
          },
          select: { providerMessageId: true },
        },
      },
    });
    for (const message of messages) {
      const cardId = message.notifications[0]?.providerMessageId;
      if (
        !cardId ||
        !(await authorizeLarkFeedback(prisma, config, message.id))
      ) {
        await prisma.larkMessage.updateMany({
          where: { id: message.id, finalReply: 'PENDING' },
          data: { finalReply: 'SKIPPED' },
        });
        continue;
      }
      const receipt = {
        workspaceId: config.workspaceId,
        invocationId: message.invocationId,
        kind: 'finalReply' as const,
      };
      const anchor = await dependencies.claimLarkDelivery(prisma, receipt);
      if (!anchor) continue;
      let sent = false;
      let includesReport = false;
      try {
        const analysis =
          message.kind === 'REPOSITORY_ANALYSIS' &&
          message.processingState === 'COMPLETED'
            ? await feedbackReportCard(
                prisma,
                config,
                message.id,
                message.invocationId,
              )
            : undefined;
        includesReport = analysis?.includesReport === true;
        const card = analysis
          ? analysis.card
          : message.finalText
            ? await storedFeedbackCard(
                prisma,
                config,
                message,
                openReply(
                  config.workspaceId,
                  message.invocationId,
                  message.finalText,
                ),
              )
            : message.processingState === 'UNKNOWN'
              ? feedbackUnknown
              : feedbackFailure;
        if (!(await authorizeLarkFeedback(prisma, config, message.id)))
          continue;
        sent = await waitForAcknowledgement(
          client.updateStatusCard({ ...anchor, messageId: cardId }, card),
        );
      } finally {
        await dependencies.finishLarkDelivery(prisma, {
          ...receipt,
          sent,
          // 原卡片地址已由通知记录保存。仅实际展示结论才登记分析报告的送达标识。
          replyMessageId:
            message.kind !== 'REPOSITORY_ANALYSIS' || includesReport
              ? cardId
              : undefined,
        });
      }
    }
  }

  async function processQueued(officeManagement?: boolean): Promise<void> {
    // 只负责回执的 Worker 不能抢占需要模型分诊的任务。
    if (!('responsesUrl' in configuration)) return;
    const message = await dependencies.claimNextLarkMessage(prisma, {
      ...configuration,
      feedbackEnabled: Boolean(feedback),
      officeManagement,
    });
    if (!message) return;
    if (message.responder) {
      const outcome = await processLarkResponder(
        prisma,
        configuration,
        codexReceipts ? configuration : undefined,
        client,
        message,
      );
      if (outcome !== 'local') return;
    }
    if (message.kind === 'FEEDBACK') {
      if (!feedback) throw new Error('Feedback runtime unavailable');
      await processFeedback(message, feedback);
      return;
    }
    try {
      const office = await processOfficeMessage(
        prisma,
        configuration,
        configuration.officeSearch,
        client,
        message,
      );
      if (office) {
        if (office !== 'handled') {
          await deliver(message.invocationId, message.workspaceId, office.text);
          await dependencies.finishLarkProcessing(prisma, {
            id: message.id,
            workspaceId: message.workspaceId,
            state: 'COMPLETED',
          });
        }
        return;
      }
      const result = await dependencies.runLarkChatAgent(
        prisma,
        configuration,
        {
          invocationId: message.invocationId,
          workspaceId: message.workspaceId,
          actorId: message.actorId,
          senderOpenId: message.senderOpenId,
          conversationKey: message.conversationKey,
          chatType: message.chatType,
          chatId: message.anchor.chatId,
          instruction: message.instruction,
          conversationProtocol: message.conversationProtocol,
          legacyPullRequestAllowed: message.legacyPullRequestAllowed,
          acknowledgeFieldRequest:
            reactionPilotChatId && message.anchor.chatId === reactionPilotChatId
              ? async () => {
                  await waitForAcknowledgement(
                    acknowledge(message.invocationId, message.workspaceId),
                  ).catch(() => false);
                }
              : undefined,
        },
      );
      if (result.ephemeralReply && !result.waitingPr) {
        await deliver(message.invocationId, message.workspaceId, result.text);
        await dependencies.finishLarkProcessing(prisma, {
          id: message.id,
          workspaceId: message.workspaceId,
          state: 'COMPLETED',
        });
        return;
      }
      await dependencies.finishLarkProcessing(prisma, {
        id: message.id,
        workspaceId: message.workspaceId,
        state: result.waitingAnalysis
          ? 'WAITING_ANALYSIS'
          : result.waitingPr
            ? 'WAITING_PR'
            : 'COMPLETED',
        finalText: result.waitingPr
          ? undefined
          : protectReply(
              message.workspaceId,
              message.invocationId,
              result.text,
            ),
      });
      if (
        result.waitingAnalysis &&
        'repositoryAnalysis' in configuration &&
        configuration.repositoryAnalysis
      ) {
        await deliverAnalysisReceipts();
      }
      if (!result.waitingPr) {
        await deliver(message.invocationId, message.workspaceId, result.text);
      }
    } catch (error) {
      if (
        (message.officeRead || configuration.officeSearch) &&
        (message.kind === 'CHAT' || message.kind === 'CONVERSATION') &&
        (await stopFailedOfficeRead(
          prisma,
          message,
          larkChatFailureCategory(error) === 'timeout'
            ? 'TIMEOUT'
            : 'UNAVAILABLE',
        ))
      )
        return;
      await prisma.auditEvent
        .create({
          data: {
            workspaceId: message.workspaceId,
            actorId: message.actorId,
            action: 'lark.chat_processing_failed',
            metadata: { category: larkChatFailureCategory(error) },
          },
        })
        .catch(() => undefined);
      const prJob = await prisma.job
        .findFirst({
          where: {
            invocationId: message.invocationId,
            invocation: {
              workspaceId: message.workspaceId,
              actorId: message.actorId,
              source: 'FEISHU',
            },
          },
          select: { id: true, capabilityId: true },
        })
        .catch(() => null);
      await dependencies
        .finishLarkProcessing(prisma, {
          id: message.id,
          workspaceId: message.workspaceId,
          state:
            prJob?.capabilityId === 'repository.analyze.v1'
              ? 'WAITING_ANALYSIS'
              : prJob
                ? 'WAITING_PR'
                : 'UNKNOWN',
        })
        .catch(() => undefined);
      if (!prJob) {
        await deliver(
          message.invocationId,
          message.workspaceId,
          '本次处理结果不确定，请核对相关资源或任务状态。',
        ).catch(() => undefined);
      }
    }
  }

  async function processFinals(): Promise<void> {
    const select = {
      id: true,
      kind: true,
      supplementState: true,
      contextSource: true,
      githubAutomationRequest: { select: { pullRequestNumber: true } },
      supplementExclusionReason: true,
      supplementTarget: {
        select: {
          id: true,
          contextSource: true,
          finalReply: true,
          finalReplyMessageId: true,
          processingState: true,
        },
      },
      invocationId: true,
      processingState: true,
      senderOpenId: true,
      chatType: true,
      chatId: true,
      taskArtifacts: {
        where: { state: 'READY', deletedAt: null },
        select: { publicId: true },
      },
      finalText: true,
      invocation: {
        select: {
          workspaceId: true,
          actorId: true,
          conversationKey: true,
          job: {
            select: {
              status: true,
              capabilityId: true,
              repositoryAnalysis: true,
              attempts: {
                orderBy: { number: 'desc' },
                take: 1,
                select: {
                  execution: {
                    select: {
                      reason: true,
                      codeTaskChecks: true,
                      codeTaskTestAssessment: true,
                      codeDeliveryClaimedAt: true,
                      codeSupplementPhase: true,
                      artifacts: {
                        where: { name: 'PULL_REQUEST' },
                        select: { value: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    } as const;
    const scope = {
      contextSource: { notIn: ['FEEDBACK', officeReadSource] },
      kind: {
        in: [
          'CHAT' as const,
          'CONVERSATION' as const,
          'PLAN_EXECUTION' as const,
          'GITHUB_AUTOMATION' as const,
          'ATTACHMENT' as const,
          'ARTIFACT_CONTROL' as const,
          'REPOSITORY_ANALYSIS' as const,
        ],
      },
      appId: configuration.appId,
      tenantKey: configuration.tenantKey,
      invocation: { workspaceId: configuration.workspaceId },
      finalReply: 'PENDING' as const,
      AND: [admittedDevelopmentMessage],
    };
    const terminals = await prisma.larkMessage.findMany({
      where: {
        ...scope,
        kind: {
          in: [
            'GITHUB_AUTOMATION',
            'CHAT',
            'CONVERSATION',
            'PLAN_EXECUTION',
            'REPOSITORY_ANALYSIS',
            'SUPPLEMENT',
          ],
        },
        OR: [
          { processingState: 'COMPLETED', finalText: { not: null } },
          { processingState: { in: ['FAILED', 'UNKNOWN'] } },
          {
            kind: 'SUPPLEMENT',
            processingState: 'RECORDED',
            supplementState: { in: ['NOT_INCLUDED', 'UNKNOWN'] },
            OR: [
              { supplementExclusionReason: null },
              {
                supplementExclusionReason: {
                  in: ['CODE_TARGET', 'CODE_SCOPE'],
                },
              },
              {
                supplementTarget: {
                  is: { finalReply: { in: ['SENT', 'SKIPPED', 'UNKNOWN'] } },
                },
              },
            ],
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select,
    });
    const pendingPrs = await prisma.larkMessage.findMany({
      where: {
        ...scope,
        processingState: { in: ['WAITING_PR', 'WAITING_ANALYSIS'] },
      },
      orderBy: { createdAt: 'asc' },
      take: 20,
      select,
    });
    const messages = [...terminals, ...pendingPrs];
    for (const message of messages) {
      if (message.kind === 'SUPPLEMENT') {
        const target = message.supplementTarget;
        if (message.contextSource === 'OFFICE_SUPPLEMENT') {
          await deliver(
            message.invocationId,
            message.invocation.workspaceId,
            message.supplementState === 'UNKNOWN'
              ? '无法确认这条补充是否已纳入，请核对最终回复。'
              : '这条补充未纳入本次检索。如需处理，请独立提问。',
          );
          continue;
        }
        if (
          target?.contextSource === 'FEEDBACK' &&
          (!feedback ||
            !(await authorizeLarkFeedback(prisma, feedback, target.id)))
        ) {
          await prisma.larkMessage.updateMany({
            where: { ...scope, id: message.id, kind: 'SUPPLEMENT' },
            data: { finalReply: 'SKIPPED' },
          });
          continue;
        }
        if (message.contextSource === 'CODE_SUPPLEMENT') {
          const text =
            message.supplementExclusionReason === 'CODE_TARGET'
              ? '这条消息的开发目标与当前任务不一致，未纳入。请另起话题，原任务继续处理。'
              : message.supplementExclusionReason === 'CODE_SCOPE'
                ? '无法确认这条补充在已确认的方案范围内，未纳入。请由原发起人重新确认方案。'
                : message.supplementState === 'UNKNOWN'
                  ? '无法确认这条补充是否已纳入代码任务，请核对最终结果。'
                  : '这条补充未纳入本次代码任务，也没有新建任务。';
          await deliver(
            message.invocationId,
            message.invocation.workspaceId,
            text,
          );
          continue;
        }
        const budget =
          message.supplementExclusionReason === 'ANALYSIS_MODEL_BUDGET';
        if (
          budget &&
          (!target ||
            target.finalReply === 'PENDING' ||
            target.finalReply === 'CLAIMED')
        )
          continue;
        const delivered =
          target?.processingState === 'COMPLETED' &&
          target.finalReply === 'SENT' &&
          !!target.finalReplyMessageId;
        if (
          message.supplementState === 'NOT_INCLUDED' ||
          message.supplementState === 'UNKNOWN'
        )
          await deliver(
            message.invocationId,
            message.invocation.workspaceId,
            budget && delivered
              ? '本次分析剩余模型额度不足，已交付第一版，这条补充未纳入'
              : message.supplementState === 'NOT_INCLUDED'
                ? '这条补充未能纳入本次回答，请重新发送。'
                : '无法确认这条补充是否已纳入本次回答，请核对最终回复。',
          );
        continue;
      }
      if (message.processingState === 'COMPLETED') {
        if (message.finalText) {
          await deliver(
            message.invocationId,
            message.invocation.workspaceId,
            openReply(
              message.invocation.workspaceId,
              message.invocationId,
              message.finalText,
            ),
          );
        }
        continue;
      }
      if (
        ['WAITING_PR', 'WAITING_ANALYSIS'].includes(message.processingState)
      ) {
        const job = message.invocation.job;
        if (!job || !['COMPLETED', 'FAILED', 'CANCELLED'].includes(job.status))
          continue;
        if (configuration.conversation) {
          const { closeConversationExecution } = await import('@deepauto/db');
          await closeConversationExecution(
            prisma,
            configuration,
            message.invocationId,
          );
        }
        const execution = job.attempts[0]?.execution;
        const artifact = execution?.artifacts[0]?.value;
        const prefix = `https://github.com/${configuration.repository}/pull/`;
        const prUrl =
          artifact?.startsWith(prefix) &&
          /^\d+$/.test(artifact.slice(prefix.length))
            ? artifact
            : null;
        let text =
          job.status === 'COMPLETED'
            ? prUrl
              ? `PR 已创建：${prUrl}`
              : '代码任务已完成，但没有收到可验证的 PR 链接，请查看执行记录。'
            : `代码任务${job.status === 'CANCELLED' ? '已取消' : '失败'}，未交付 PR。`;
        if (job.capabilityId === 'repository.change-pr.v1') {
          const number = message.githubAutomationRequest?.pullRequestNumber;
          if (job.status === 'COMPLETED' && prUrl && number)
            text =
              prUrl === prefix + number
                ? '已更新原 PR，' + prUrl
                : '无法核对原 PR 的更新结果，请查看执行记录。';
          else if (
            job.status === 'COMPLETED' &&
            execution?.codeSupplementPhase &&
            !execution.codeDeliveryClaimedAt &&
            !artifact
          )
            text = '代码任务已完成，没有需要推送的变更。';
          else if (
            job.status !== 'COMPLETED' &&
            execution?.codeSupplementPhase &&
            (job.status === 'FAILED' || execution.codeDeliveryClaimedAt)
          )
            text = codeTaskFailure(execution);
        }
        if (job.capabilityId === 'repository.analyze.v1') {
          const report = job.repositoryAnalysis;
          const authorized =
            report &&
            (message.chatType !== 'GROUP' ||
              configuration.allowedGroupChatIds?.includes(message.chatId)) &&
            report.workspaceId === message.invocation.workspaceId &&
            report.actorId === message.invocation.actorId &&
            report.conversationKey === message.invocation.conversationKey &&
            report.senderOpenId === message.senderOpenId &&
            report.appId === configuration.appId &&
            report.tenantKey === configuration.tenantKey &&
            (await prisma.workspaceMember.findFirst({
              where: {
                id: report.actorId,
                workspaceId: report.workspaceId,
                larkOpenId: report.senderOpenId,
                active: true,
              },
              select: { id: true },
            })) &&
            (await prisma.workspaceRepository.findFirst({
              where: {
                workspaceId: report.workspaceId,
                providerRepositoryId: report.repositoryId,
                enabled: true,
              },
              select: { id: true },
            }));
          if (!authorized) continue;
          const encrypted = report.reportEncrypted;
          text = encrypted
            ? (() => {
                const result = JSON.parse(
                  configuration.cipher.decrypt(
                    encrypted,
                    analysisAAD(report, 'report'),
                  ),
                );
                return `只读分析 ${result.status}：${report.publicId}\n版本：${report.fixedCommit}\n${String(result.safeSummary).slice(0, 1800)}\n计入额度（结算或保守预留）：输入 ${result.usedBudget?.inputTokens ?? 0} / 输出 ${result.usedBudget?.outputTokens ?? 0} token，文件 ${result.usedBudget?.files ?? 0}，源码 ${result.usedBudget?.sourceBytes ?? 0} 字节。\n详情：/analysis ${report.publicId}\n${result.status === 'incomplete' ? `确认追加预算续接：/analyze continue ${report.publicId} medium` : ''}`;
              })()
            : `只读分析${job.status === 'CANCELLED' ? '已取消' : '未能交付报告'}。`;
        }
        if (message.taskArtifacts.length)
          text += `\n登记产物：${message.taskArtifacts.map((item) => `/artifact ${item.publicId}`).join('；')}`;
        const updated = await prisma.larkMessage.updateMany({
          where: { id: message.id, processingState: message.processingState },
          data: {
            processingState:
              job.status === 'COMPLETED' ? 'COMPLETED' : 'FAILED',
            processingFinishedAt: new Date(),
            finalText: protectReply(
              message.invocation.workspaceId,
              message.invocationId,
              text,
            ),
          },
        });
        if (updated.count === 1)
          await deliver(
            message.invocationId,
            message.invocation.workspaceId,
            text,
          );
      } else {
        if (message.processingState === 'UNKNOWN' && message.invocation.job) {
          await prisma.larkMessage.updateMany({
            where: { id: message.id, processingState: 'UNKNOWN' },
            data: {
              processingState:
                message.invocation.job.capabilityId === 'repository.analyze.v1'
                  ? 'WAITING_ANALYSIS'
                  : 'WAITING_PR',
              processingFinishedAt: null,
            },
          });
          continue;
        }
        await deliver(
          message.invocationId,
          message.invocation.workspaceId,
          message.processingState === 'FAILED'
            ? message.finalText
              ? openReply(
                  message.invocation.workspaceId,
                  message.invocationId,
                  message.finalText,
                )
              : '本次任务未能完成。'
            : '本次处理结果不确定，请核对相关资源或任务状态。',
        );
      }
    }
  }

  async function tick(): Promise<void> {
    if (stopped || active) return;
    active = (async () => {
      await dependencies.markStaleLarkDeliveriesUnknown(prisma, {
        kind: {
          in: [
            'CHAT',
            'CONVERSATION',
            'SUPPLEMENT',
            'GITHUB_AUTOMATION',
            'PLAN_EXECUTION',
            'REPOSITORY_ANALYSIS',
            'FEEDBACK',
          ],
        },
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        workspaceId: configuration.workspaceId,
        before: new Date(Date.now() - 10 * 60_000),
      });
      await dependencies.markStaleLarkMessagesUnknown(prisma, {
        kind: {
          in: [
            'CHAT',
            'CONVERSATION',
            'PLAN_EXECUTION',
            'REPOSITORY_ANALYSIS',
            'FEEDBACK',
          ],
        },
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        workspaceId: configuration.workspaceId,
        before: new Date(Date.now() - 10 * 60_000),
      });
      await processAcknowledgements();
      await processFinals();
    })();
    try {
      await active?.catch(() => undefined);
    } finally {
      active = undefined;
    }
  }

  const timer = setInterval(() => {
    void tick().catch(() => undefined);
    void tickQueued();
  }, 1_000);
  function startReceiptPump(
    process: () => Promise<void>,
    intervalMilliseconds = 1_000,
  ) {
    let inFlight: Promise<void> | undefined;
    const poll = () => {
      if (stopped || inFlight) return;
      inFlight = process()
        .catch(() => undefined)
        .finally(() => {
          inFlight = undefined;
        });
    };
    const interval = setInterval(poll, intervalMilliseconds);
    poll();
    return async () => {
      clearInterval(interval);
      await inFlight;
    };
  }
  const stopCodexPumps = codexReceipts
    ? [
        startReceiptPump(processCodexAcknowledgements),
        startReceiptPump(processCodexCards),
        startReceiptPump(processCodexFinals),
        startReceiptPump(async () => {
          const before = new Date(Date.now() - 10 * 60_000);
          await Promise.all([
            dependencies.markStaleLarkDeliveriesUnknown(prisma, {
              ...configuration,
              before,
              kind: { in: ['CODEX_FEISHU_QA', 'CODEX_FEISHU_OFFICE'] },
            }),
            markStaleLarkCodexCardsUnknown(prisma, configuration, before),
          ]);
        }, 60_000),
      ]
    : [];
  const officeServices =
    'officeSearch' in configuration ? configuration.officeSearch : undefined;
  const stopOfficeManagement = officeServices
    ? startReceiptPump(() => processQueued(true))
    : undefined;
  const stopOfficeNotices = officeServices
    ? startReceiptPump(() =>
        deliverOfficeNotices(prisma, configuration, client, officeServices),
      )
    : undefined;
  const stopOfficeCleanup =
    'officeSearch' in configuration && configuration.officeSearch
      ? startReceiptPump(() => expireOfficeReads(prisma, configuration), 60_000)
      : undefined;
  const stopFeedbackPumps = feedback
    ? [
        startReceiptPump(() =>
          deliverNextFeedbackNotice(prisma, feedback, client),
        ),
        startReceiptPump(() => deliverFeedbackResults(feedback)),
      ]
    : [];
  async function tickQueued(): Promise<void> {
    if (stopped || queuedActive) return;
    queuedActive = processQueued(officeServices ? false : undefined);
    try {
      await queuedActive.catch(() => undefined);
    } finally {
      queuedActive = undefined;
    }
  }
  void tick().catch(() => undefined);
  void tickQueued();
  return {
    async close() {
      stopped = true;
      clearInterval(timer);
      await Promise.all(
        [...stopCodexPumps, ...stopFeedbackPumps].map((stop) => stop()),
      );
      await active;
      await queuedActive;
      await stopOfficeCleanup?.();
      await stopOfficeManagement?.();
      await stopOfficeNotices?.();
      client.close();
    },
  };
}
