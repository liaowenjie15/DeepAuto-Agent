import {
  codexFeishuCapabilityId,
  codexFeishuOfficeCapabilityId,
  codexFeishuPilotTextSchema,
} from '@deepauto/contracts';
import {
  analysisAAD,
  type ConversationConfiguration,
  claimLarkCodexCard,
  claimLarkDelivery,
  claimNextLarkMessage,
  claimRepositoryAnalysisReceipt,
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
  terminalLarkCodexJobs,
} from '@deepauto/db';
import { createFeishuClient, type FeishuClient } from '@deepauto/lark';
import {
  type LarkChatConfiguration,
  runLarkChatAgent,
} from './lark-chat-agent';
import { selectCodexFeishuReaction, selectLarkReaction } from './lark-reaction';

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

function waitForLarkDelivery<T>(attempt: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => resolve(undefined), 3_000);
    void attempt.then(
      (value) => {
        clearTimeout(deadline);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(deadline);
        reject(error);
      },
    );
  });
}

async function waitForAcknowledgement(
  attempt: Promise<void>,
): Promise<boolean> {
  return Boolean(await waitForLarkDelivery(attempt.then(() => true)));
}

const codexCards = {
  QUEUED: { title: '已排队', text: '等待 Codex Runner 领取。', status: 'info' },
  RUNNING: {
    title: '运行中',
    text: 'Codex Runner 已领取任务。',
    status: 'info',
  },
  COMPLETED: { title: '完成', text: '回答将发回此会话。', status: 'success' },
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

  async function deliver(
    invocationId: string,
    workspaceId: string,
    text: string,
  ): Promise<void> {
    const message = await prisma.larkMessage.findFirst({
      where: {
        invocationId,
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        invocation: { workspaceId },
      },
      select: {
        senderOpenId: true,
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
    if (!member) return;
    if (message.kind === 'REPOSITORY_ANALYSIS') {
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
    const message = await prisma.larkMessage.findFirst({
      where: {
        invocationId,
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        invocation: { workspaceId },
      },
      select: {
        senderOpenId: true,
        kind: true,
        chatType: true,
        chatId: true,
        invocation: { select: { actorId: true } },
      },
    });
    if (!message) return;
    const isFeishuCodex = message.kind === 'CODEX_FEISHU_QA';
    const isOffice = message.kind === 'CODEX_FEISHU_OFFICE';
    const useDynamicReaction =
      !!reactionPilotChatId &&
      message.chatType === 'GROUP' &&
      message.chatId === reactionPilotChatId &&
      configuration.allowedGroupChatIds?.includes(message.chatId) &&
      (message.kind === 'CHAT' || message.kind === 'CONVERSATION');
    const member = await prisma.workspaceMember.findFirst({
      where: {
        id: message.invocation.actorId,
        workspaceId,
        larkOpenId: message.senderOpenId,
        active: true,
      },
      select: { id: true },
    });
    if (!member) return;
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
          where: { id: invocationId, workspaceId, actorId: member.id },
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
        kind: {
          in: ['CHAT', 'CONVERSATION', 'PLAN_EXECUTION', 'REPOSITORY_ANALYSIS'],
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
        const stage: LarkCodexCardStage =
          message.codexCardDelivery === 'PENDING'
            ? 'QUEUED'
            : job.status === 'COMPLETED'
              ? 'COMPLETED'
              : status === 'TIMED_OUT'
                ? 'TIMED_OUT'
                : job.status === 'FAILED' || job.status === 'CANCELLED'
                  ? 'FAILED'
                  : 'RUNNING';
        const claimedAt = await claimLarkCodexCard(
          prisma,
          configuration,
          message,
        );
        if (!claimedAt) return;
        let messageId: string | undefined;
        try {
          const card =
            message.kind === 'CODEX_FEISHU_OFFICE' &&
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
          execution.capabilityId === codexFeishuCapabilityId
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

  async function processQueued(): Promise<void> {
    // The persisted ACK/final delivery pump also runs without a model provider.
    if (!('responsesUrl' in configuration)) return;
    const message = await dependencies.claimNextLarkMessage(
      prisma,
      configuration,
    );
    if (!message) return;
    try {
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
      kind: {
        in: [
          'CHAT' as const,
          'CONVERSATION' as const,
          'PLAN_EXECUTION' as const,
          'ATTACHMENT' as const,
          'ARTIFACT_CONTROL' as const,
          'REPOSITORY_ANALYSIS' as const,
        ],
      },
      appId: configuration.appId,
      tenantKey: configuration.tenantKey,
      invocation: { workspaceId: configuration.workspaceId },
      finalReply: 'PENDING' as const,
    };
    const terminals = await prisma.larkMessage.findMany({
      where: {
        ...scope,
        kind: {
          in: ['CHAT', 'CONVERSATION', 'PLAN_EXECUTION', 'REPOSITORY_ANALYSIS'],
        },
        OR: [
          { processingState: 'COMPLETED', finalText: { not: null } },
          { processingState: { in: ['FAILED', 'UNKNOWN'] } },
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
        const artifact = job.attempts[0]?.execution?.artifacts[0]?.value;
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
          text = report?.reportEncrypted
            ? (() => {
                const result = JSON.parse(
                  configuration.cipher.decrypt(
                    report.reportEncrypted!,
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
          in: ['CHAT', 'CONVERSATION', 'PLAN_EXECUTION', 'REPOSITORY_ANALYSIS'],
        },
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        workspaceId: configuration.workspaceId,
        before: new Date(Date.now() - 10 * 60_000),
      });
      await dependencies.markStaleLarkMessagesUnknown(prisma, {
        kind: {
          in: ['CHAT', 'CONVERSATION', 'PLAN_EXECUTION', 'REPOSITORY_ANALYSIS'],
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
  async function tickQueued(): Promise<void> {
    if (stopped || queuedActive) return;
    queuedActive = processQueued();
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
      await Promise.all(stopCodexPumps.map((stop) => stop()));
      await active;
      await queuedActive;
      client.close();
    },
  };
}
