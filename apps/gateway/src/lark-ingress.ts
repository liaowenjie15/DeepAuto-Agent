import {
  codexFeishuNativeTextSchema,
  isSafeExecutionSummary,
  type LarkOfficePilot,
  officeControl,
} from '@deepauto/contracts';
import type { PrismaClient } from '@deepauto/db';
import {
  authorizeInboundInvocation,
  continueDocComment,
  createGitHubAuthorizationSnapshot,
  createOrGetGitHubAutomationRequest,
  createOrGetLarkMessage,
  getActiveGitHubIdentityBinding,
  getLarkFeedbackChatId,
  isLarkAnalysisCommand,
  isLarkRepositoryAnalysisInstruction,
  isLarkResponderText,
  isSafeAnalysisQuestion,
  LarkMessageAdmissionRejected,
  OfficeControlUnavailable,
  recordLarkFeedback,
  resolveLarkActiveTask,
} from '@deepauto/db';
import type {
  GitHubOAuthProvider,
  GitHubRepositoryPermissionReader,
} from '@deepauto/github';
import {
  type FeishuClient,
  type ParsedLarkMessage,
  parseLarkSdkMessage,
} from '@deepauto/lark';
import { admitFeishuCodex } from './admit-feishu-codex';
import {
  codeReplyTarget,
  type GitHubAutomationTargetParseResult,
  isGitHubAutomationRequest,
  isGitHubDevelopmentRequest,
  isSeparateGitHubRequest,
  parseGitHubAutomationTarget,
} from './github-automation-target';
import { createGitHubOAuthBindingUrl } from './github-oauth';
import { handleLarkCardAction } from './lark-card-action-ingress';
import { handleDocComment } from './lark-doc-comment-ingress';
import {
  type createLarkOfficeOperations,
  officePolicyHash,
} from './lark-office-operations';
import { parseLarkTaskControlCommand } from './lark-task-control-command';

export type LarkIngressConfiguration = {
  appId: string;
  tenantKey: string;
  workspaceId: string;
  botOpenId: string;
  allowedGroupChatIds: readonly string[];
  client: FeishuClient;
  taskControlEnabled?: boolean;
  conversationEnabled?: boolean;
  repositoryAnalysisEnabled?: boolean;
  codeRepository?: import('@deepauto/db').AnalysisRepository;
  analysisRepository?: import('@deepauto/db').AnalysisRepository;
  attachmentsEnabled?: boolean;
  attachmentCipher?: import('@deepauto/db').LarkTokenCipher;
  nativeExecution?: boolean;
  codexPilot?: {
    memberId: string;
    groupChatId: string;
    texts?: readonly string[];
  };
  officeReservedTexts?: readonly string[];
  office?: Pick<
    ReturnType<typeof createLarkOfficeOperations>,
    'confirm' | 'authorize'
  > & {
    pilot: LarkOfficePilot;
  };
  githubAutomation?: {
    repository: string;
    repositoryId: string;
    permissionReader: GitHubRepositoryPermissionReader;
    oauthProvider: GitHubOAuthProvider;
    development?: {
      readBase: ReturnType<
        typeof import('@deepauto/github').createGitHubRepositoryBaseReader
      >;
      inspectEditable: import('@deepauto/github').GitHubMergeProvider['inspectEditable'];
    };
  };
};

export type LarkIngressDependencies = {
  nativeEnabled: (
    db: PrismaClient,
    scope: Pick<
      LarkIngressConfiguration,
      'workspaceId' | 'appId' | 'tenantKey'
    >,
  ) => Promise<boolean | 'v2'>;
  authorizeInboundInvocation: typeof authorizeInboundInvocation;
  createOrGetLarkMessage: typeof createOrGetLarkMessage;
  resolveLarkActiveTask: typeof resolveLarkActiveTask;
  getLarkFeedbackChatId: typeof getLarkFeedbackChatId;
  recordLarkFeedback: typeof recordLarkFeedback;
  getActiveGitHubIdentityBinding: typeof getActiveGitHubIdentityBinding;
  createGitHubAuthorizationSnapshot: typeof createGitHubAuthorizationSnapshot;
  createOrGetGitHubAutomationRequest: typeof createOrGetGitHubAutomationRequest;
  createGitHubOAuthBindingUrl: typeof createGitHubOAuthBindingUrl;
  parseGitHubAutomationTarget: typeof parseGitHubAutomationTarget;
  parseLarkSdkMessage: typeof parseLarkSdkMessage;
};

const defaultDependencies: LarkIngressDependencies = {
  async nativeEnabled(db, scope) {
    const policy = await db.larkOfficePolicy.findUnique({
      where: { workspaceId_appId_tenantKey: scope },
      select: { nativeEnabled: true, nativeVersion: true },
    });
    if (!policy?.nativeEnabled) return false;
    if (policy.nativeVersion === 2) return 'v2';
    if (policy.nativeVersion !== 1) throw new Error('Unknown native policy');
    return true;
  },
  authorizeInboundInvocation,
  createOrGetLarkMessage,
  resolveLarkActiveTask,
  getLarkFeedbackChatId,
  recordLarkFeedback,
  getActiveGitHubIdentityBinding,
  createGitHubAuthorizationSnapshot,
  createOrGetGitHubAutomationRequest,
  createGitHubOAuthBindingUrl,
  parseGitHubAutomationTarget,
  parseLarkSdkMessage,
};

function rejectionText(result: GitHubAutomationTargetParseResult): string {
  if (result.ok) return '请求格式已验证。';
  switch (result.reason) {
    case 'missing_url':
      return '请提供唯一的 GitHub PR URL，或唯一的仓库 URL 加上新 PR 任务说明。';
    case 'ambiguous_url':
      return '请求中包含多个 GitHub URL，请只保留一个目标后重新提交。';
    case 'wrong_repository':
      return '该目标仓库不在当前自动化范围内。';
    case 'invalid_url':
      return 'GitHub URL 无法定位到 PR 或仓库，请检查后重新提交。';
    case 'missing_instruction':
      return '请在 GitHub URL 后补充自然语言任务说明。';
  }
}

export function createLarkIngress(
  prisma: PrismaClient,
  configuration: LarkIngressConfiguration,
  dependencies: LarkIngressDependencies = defaultDependencies,
  canAccept: () => boolean = () => true,
) {
  const allowedGroups = new Set(configuration.allowedGroupChatIds);
  const messageScope = {
    appId: configuration.appId,
    tenantKey: configuration.tenantKey,
    workspaceId: configuration.workspaceId,
  };
  const parserOptions = {
    ...messageScope,
    botOpenId: configuration.botOpenId,
    feedbackCandidateGroups: allowedGroups,
  };
  const lastReportedAt = new Map<string, number>();

  function reportRejected(reason: string): void {
    const now = Date.now();
    const lastReported = lastReportedAt.get(reason);
    if (lastReported !== undefined && now - lastReported < 60_000) return;
    lastReportedAt.set(reason, now);
    console.warn(`Lark ingress rejected: ${reason}`);
  }

  async function replyStatus(
    anchor: Parameters<FeishuClient['replyStatusCard']>[0],
    card: Parameters<FeishuClient['replyStatusCard']>[1],
    key: string,
  ): Promise<void> {
    try {
      await configuration.client.replyStatusCard(anchor, card, key);
    } catch {
      reportRejected('automation_receipt_failed');
    }
  }

  function codeReply(message: ParsedLarkMessage, instruction: string) {
    const repository = configuration.codeRepository;
    if (
      !repository ||
      isSeparateGitHubRequest(instruction) ||
      !(
        message.parentMessageId ||
        (message.chatType === 'group' && message.rootMessageId)
      ) ||
      (message.messageType !== 'text' && message.messageType !== 'post')
    )
      return undefined;
    return {
      ...repository,
      link: codeReplyTarget(instruction, repository.repository),
    };
  }

  async function handleGitHubAutomation(
    message: NonNullable<ReturnType<typeof dependencies.parseLarkSdkMessage>>,
    authorized: Awaited<
      ReturnType<typeof dependencies.authorizeInboundInvocation>
    >,
  ): Promise<boolean> {
    const automation = configuration.githubAutomation;
    if (!automation || !authorized) return false;

    const direct = message.chatType === 'p2p';
    const development =
      automation.development &&
      isGitHubDevelopmentRequest(authorized.instruction)
        ? automation.development
        : undefined;
    const reply = codeReply(message, authorized.instruction);
    if (
      direct
        ? !/github\.com/iu.test(authorized.instruction)
        : !development && !isGitHubAutomationRequest(authorized.instruction)
    )
      return false;

    // Commit the legacy route before its first externally visible receipt.
    // A concurrent or repeated event cannot fall through from Codex to GitHub.
    const route = {
      authorized,
      anchor: message.anchor,
      senderOpenId: message.senderOpenId,
      chatType: message.chatType,
      conversationEnabled: false,
    };
    let reserved: Awaited<ReturnType<typeof createOrGetLarkMessage>>;
    try {
      reserved = await dependencies.createOrGetLarkMessage(prisma, {
        ...route,
        githubAutomation: 'reserve',
        ...(reply?.link && {
          chatReply: {
            allowedGroupChatIds: configuration.allowedGroupChatIds,
            rootMessageId: message.rootMessageId,
            parentMessageId: message.parentMessageId,
            codeReply: { ...reply, reserve: true },
            canAccept,
          },
        }),
      });
      if (
        reserved.kind !== 'GITHUB_AUTOMATION' ||
        (development && !reserved.created)
      )
        return true;
    } catch {
      reportRejected('automation_route_unavailable');
      return true;
    }
    if (direct) {
      reportRejected('automation_not_group');
      return true;
    }

    const target = dependencies.parseGitHubAutomationTarget(
      authorized.instruction,
      automation.repository,
    );
    if (!target.ok) {
      await replyStatus(
        message.anchor,
        {
          title: '请求未受理',
          text: rejectionText(target),
          status: 'warning',
        },
        `github-automation:${authorized.sourceEventId}:rejected`,
      );
      return true;
    }

    if (
      development &&
      (!isSafeAnalysisQuestion(target.target.instruction) ||
        !isSafeExecutionSummary(target.target.instruction))
    ) {
      await replyStatus(
        message.anchor,
        {
          title: '请求未受理',
          text: '请只保留一个开发目标和不含敏感信息或外部资源的任务说明。',
          status: 'warning',
        },
        `github-automation:${authorized.sourceEventId}:rejected`,
      );
      return true;
    }
    if (
      development &&
      authorized.memberRole !== 'OPERATOR' &&
      authorized.memberRole !== 'ADMIN'
    ) {
      await replyStatus(
        message.anchor,
        {
          title: '权限校验未通过',
          text: '当前成员没有代码开发权限，未创建任务。',
          status: 'warning',
        },
        `github-automation:${authorized.sourceEventId}:denied`,
      );
      return true;
    }
    const binding = await dependencies.getActiveGitHubIdentityBinding(prisma, {
      workspaceId: authorized.workspaceId,
      actorId: authorized.actorId,
      expectedLarkOpenId: message.senderOpenId,
    });
    if (!binding) {
      try {
        const url = await dependencies.createGitHubOAuthBindingUrl(prisma, {
          workspaceId: authorized.workspaceId,
          actorId: authorized.actorId,
          larkOpenId: message.senderOpenId,
          provider: automation.oauthProvider,
        });
        if (!url) throw new Error('OAuth binding state was not created');
        await configuration.client.replyCard(
          message.anchor,
          {
            title: '需要 GitHub 授权',
            text: '请完成 GitHub 授权绑定；完成后请重新发送原消息。',
            buttonText: '授权 GitHub',
            buttonUrl: url,
          },
          `github-automation:${authorized.sourceEventId}:oauth`,
        );
      } catch {
        reportRejected('automation_oauth_receipt_failed');
        await replyStatus(
          message.anchor,
          {
            title: '请求未创建',
            text: '内部安全检查失败，请稍后重新提交请求。',
            status: 'error',
          },
          `github-automation:${authorized.sourceEventId}:safety-failed`,
        );
      }
      return true;
    }

    const snapshot = await dependencies.createGitHubAuthorizationSnapshot(
      prisma,
      {
        workspaceId: authorized.workspaceId,
        actorId: authorized.actorId,
        expectedLarkOpenId: message.senderOpenId,
        repository: automation.repository,
        repositoryId: automation.repositoryId,
        readPermission: (identity) =>
          automation.permissionReader.read(identity),
      },
    );
    if (!snapshot) {
      await replyStatus(
        message.anchor,
        {
          title: '权限校验未通过',
          text: '当前 GitHub 权限不足或身份校验失败，未创建任务。',
          status: 'error',
        },
        `github-automation:${authorized.sourceEventId}:denied`,
      );
      return true;
    }

    try {
      if (!canAccept()) return true;
      const head =
        development && target.target.kind === 'PULL_REQUEST'
          ? await development.inspectEditable(target.target.pullRequestNumber)
          : null;
      const baseSha = development
        ? head
          ? head.baseSha
          : (await development.readBase()).sha
        : undefined;
      if (!canAccept()) return true;
      // 开发请求只在创建授权任务的事务里写入去除目标链接后的正文。
      const persisted = development
        ? reserved
        : await dependencies.createOrGetLarkMessage(prisma, {
            ...route,
            githubAutomation: 'authorized',
          });
      if (persisted.kind !== 'GITHUB_AUTOMATION') return true;
      const request = await dependencies.createOrGetGitHubAutomationRequest(
        prisma,
        {
          invocationId: persisted.invocationId,
          larkMessageId: persisted.larkMessageId,
          workspaceId: authorized.workspaceId,
          actorId: authorized.actorId,
          authorizationSnapshotId: snapshot.id,
          ...(development &&
            baseSha !== undefined && {
              development: {
                ...messageScope,
                originalInstruction: authorized.instruction,
                instruction: target.target.instruction,
                chatId: message.anchor.chatId,
                senderOpenId: message.senderOpenId,
                baseSha,
                headSha: head?.headSha ?? null,
                headRef: head?.headRef ?? null,
                canAccept,
              },
            }),
          repository: automation.repository,
          repositoryId: automation.repositoryId,
          target:
            target.target.kind === 'PULL_REQUEST'
              ? {
                  kind: 'PULL_REQUEST',
                  pullRequestNumber: target.target.pullRequestNumber,
                }
              : { kind: 'NEW_PULL_REQUEST' },
        },
      );
      if (!request) throw new Error('Automation request was not created');
      await replyStatus(
        message.anchor,
        {
          title: '请求已排队',
          text: request.created ? '请求已受理并排队。' : '该请求已受理并排队。',
          status: 'success',
        },
        `github-automation:${authorized.sourceEventId}:accepted`,
      );
    } catch {
      reportRejected('automation_persistence_failed');
      await replyStatus(
        message.anchor,
        {
          title: '请求未创建',
          text: '内部安全检查失败，未创建任务。',
          status: 'error',
        },
        `github-automation:${authorized.sourceEventId}:safety-failed`,
      );
    }
    return true;
  }

  async function resolveLarkMessageRoute(
    message: ParsedLarkMessage,
  ): Promise<'NORMAL' | 'FEEDBACK' | 'IGNORE'> {
    if (message.chatType === 'p2p' || message.mentionedBot) return 'NORMAL';
    if (message.rootMessageId || message.parentMessageId) return 'IGNORE';
    const feedbackChatId = await dependencies.getLarkFeedbackChatId(
      prisma,
      messageScope,
    );
    return message.anchor.chatId === feedbackChatId ? 'FEEDBACK' : 'IGNORE';
  }

  async function handle(event: unknown): Promise<void> {
    if (!canAccept()) return;
    const message = dependencies.parseLarkSdkMessage(
      event,
      parserOptions,
      reportRejected,
    );
    if (!message) return;
    if (
      message.attachments?.length &&
      (!configuration.attachmentsEnabled || !configuration.attachmentCipher)
    )
      return;
    if (
      message.chatType === 'group' &&
      !allowedGroups.has(message.anchor.chatId)
    ) {
      reportRejected('group_not_allowed');
      return;
    }

    const authorized = await dependencies.authorizeInboundInvocation(
      prisma,
      message.invocation,
    );
    if (!authorized || authorized.workspaceId !== messageScope.workspaceId) {
      reportRejected('unauthorized_member');
      return;
    }

    if (!canAccept()) return;
    // 未 @ 的反馈必须在命令、办公、附件和代码任务判断之前结束处理。
    try {
      const route = await resolveLarkMessageRoute(message);
      if (route === 'IGNORE' || !canAccept()) return;
      if (route === 'FEEDBACK') {
        if (!message.feedbackContentDigest || !configuration.attachmentCipher)
          throw new LarkMessageAdmissionRejected(
            'Missing feedback content binding',
          );
        await dependencies.recordLarkFeedback(prisma, {
          authorized,
          anchor: message.anchor,
          chatType: message.chatType,
          senderOpenId: message.senderOpenId,
          messageType: message.messageType,
          feedbackContentDigest: message.feedbackContentDigest,
          cipher: configuration.attachmentCipher,
          canAccept,
        });
        return;
      }
    } catch (error) {
      if (error instanceof LarkMessageAdmissionRejected) {
        reportRejected('feedback_admission_rejected');
        return;
      }
      reportRejected('feedback_admission_failed');
      throw new Error('FEISHU_FEEDBACK_ADMISSION_FAILED');
    }
    if (
      message.chatType === 'p2p' &&
      message.rootMessageId &&
      configuration.attachmentCipher &&
      (await continueDocComment(prisma, {
        ...message.anchor,
        workspaceId: configuration.workspaceId,
        rootMessageId: message.rootMessageId,
        senderOpenId: message.senderOpenId,
        authorized,
        canAccept,
      }))
    )
      return;
    const attachmentRequest =
      Boolean(message.attachments?.length) ||
      /^\/(?:attachment|artifact)(?:\s|$)/i.test(authorized.instruction);
    if (attachmentRequest && !configuration.attachmentsEnabled) return;

    const command = parseLarkTaskControlCommand(authorized.instruction);
    const office = configuration.office;
    const officeCommand =
      /^\/office-(authorize|confirm|reconfirm)(?:\s|$)/i.test(
        authorized.instruction,
      );
    // 专用命令和已有任务归属优先。原生准入不参考历史试点的问句或业务主题。
    const ordinary =
      !attachmentRequest &&
      !command &&
      !officeCommand &&
      !isLarkAnalysisCommand(authorized.instruction) &&
      !officeControl(authorized.instruction) &&
      (message.messageType === 'text' || message.messageType === 'post') &&
      (message.chatType === 'p2p' || message.mentionedBot);
    const policy =
      ordinary && (await dependencies.nativeEnabled(prisma, messageScope));
    // 仅 v1 的回退路径保留旧版业务分流。新版即使带仓库链接也只分诊一次。
    const native =
      policy === 'v2' ||
      (policy &&
        !isLarkRepositoryAnalysisInstruction(authorized.instruction) &&
        !isGitHubAutomationRequest(authorized.instruction) &&
        !isGitHubDevelopmentRequest(authorized.instruction));
    if (native && !configuration.nativeExecution) {
      reportRejected('native_unavailable');
      return;
    }
    if (
      native &&
      !codexFeishuNativeTextSchema.safeParse(authorized.instruction).success
    ) {
      reportRejected('native_data_boundary');
      return;
    }
    const officeRequest = native
      ? undefined
      : office?.pilot.requests.find(
          ({ text }) => text === authorized.instruction,
        );
    if (
      officeCommand ||
      officeRequest ||
      (!native &&
        configuration.officeReservedTexts?.includes(authorized.instruction))
    ) {
      if (
        !office ||
        !canAccept() ||
        attachmentRequest ||
        command ||
        authorized.workspaceId !== configuration.workspaceId ||
        authorized.actorId !== office.pilot.memberId ||
        (message.chatType === 'group' &&
          message.anchor.chatId !== office.pilot.groupChatId)
      ) {
        reportRejected('office_pilot_not_allowed');
        return;
      }
      const scope = {
        ...message.anchor,
        workspaceId: authorized.workspaceId,
        actorId: authorized.actorId,
        conversationKey: authorized.conversationKey,
        senderOpenId: message.senderOpenId,
      };
      try {
        if (officeCommand) {
          const confirmation =
            /^\/office-(confirm|reconfirm) ([A-Za-z0-9_-]{43})$/.exec(
              authorized.instruction,
            );
          const text = confirmation?.[2]
            ? await office.confirm(
                scope,
                confirmation[2],
                confirmation[1] === 'reconfirm',
              )
            : authorized.instruction === '/office-authorize'
              ? message.chatType === 'p2p'
                ? '请在 5 分钟内完成办公试点授权，再回原会话重发请求。\n' +
                  (await office.authorize(scope))
                : '请在机器人私聊发送 /office-authorize。'
              : '请由发起人使用原会话中收到的完整办公转让确认指令。';
          await configuration.client.reply(
            message.anchor,
            text,
            `lark-office-control:${authorized.sourceEventId}`,
          );
        } else if (officeRequest) {
          if (
            officeRequest.operation === 'read' &&
            officeRequest.identity === 'user' &&
            message.chatType !== 'p2p'
          ) {
            await configuration.client.reply(
              message.anchor,
              '请在机器人私聊发起这项测试读取。',
              `lark-office-private:${authorized.sourceEventId}`,
            );
            return;
          }
          if (isLarkRepositoryAnalysisInstruction(authorized.instruction))
            return;
          await admitFeishuCodex(
            prisma,
            {
              kind: 'office',
              authorized,
              anchor: message.anchor,
              senderOpenId: message.senderOpenId,
              chatType: message.chatType,
              idempotencyKey: message.invocation.idempotencyKey,
              officePilot: office.pilot,
              officePolicyHash: officePolicyHash(office.pilot, officeRequest),
            },
            dependencies.createOrGetLarkMessage,
          );
        }
      } catch {
        reportRejected('office_operation_unavailable');
        await configuration.client
          .reply(
            message.anchor,
            '本次办公请求暂时无法处理。如已收到创建或转让回执，请以原文档为准。',
            `lark-office-control:${authorized.sourceEventId}`,
          )
          .catch(() => undefined);
      }
      return;
    }
    const pilot = configuration.codexPilot;
    // 裸命令只接受本人键入的纯文本。富文本的引用、代码块和附件说明没有停止权限。
    if (
      command?.officeOnly &&
      (message.messageType !== 'text' ||
        message.plainText?.trim() !== '/kill' ||
        attachmentRequest)
    )
      return;
    const officeControlOnly =
      command?.officeOnly || configuration.taskControlEnabled === false;
    if (
      command &&
      officeControlOnly &&
      (command.scope !== 'self' ||
        !['status', 'cancel'].includes(command.action))
    )
      return;
    if (
      configuration.conversationEnabled === false &&
      command &&
      ['plan', 'plan_reset', 'execute'].includes(command.action)
    )
      return;

    if (
      !attachmentRequest &&
      configuration.githubAutomation &&
      message.chatType === 'group' &&
      command?.action === 'execute'
    ) {
      await replyStatus(
        message.anchor,
        {
          title: '请指定 GitHub 执行目标',
          text: '请发送 GitHub PR 链接或仓库链接，并说明需要执行的操作。',
          status: 'warning',
        },
        `github-automation:${authorized.sourceEventId}:plan-execution`,
      );
      return;
    }

    if (
      !native &&
      !attachmentRequest &&
      !command &&
      (await handleGitHubAutomation(message, authorized))
    )
      return;

    // 这里只登记分诊资格。回复关系和运行中的补充在同一个入站事务内优先裁决。
    const responder = native
      ? {
          native: policy === 'v2' ? ('v2' as const) : (true as const),
          memberId: authorized.actorId,
          groupChatId: message.anchor.chatId,
          idempotencyKey: message.invocation.idempotencyKey,
          canAccept,
        }
      : pilot &&
          !attachmentRequest &&
          !command &&
          !message.mentions?.length &&
          message.messageType === 'text' &&
          authorized.actorId === pilot.memberId &&
          (message.chatType === 'p2p' ||
            (message.mentionedBot &&
              message.anchor.chatId === pilot.groupChatId)) &&
          (pilot.texts
            ? message.plainText === authorized.instruction &&
              pilot.texts.includes(authorized.instruction)
            : message.invocation.instruction === authorized.instruction) &&
          !isLarkRepositoryAnalysisInstruction(authorized.instruction) &&
          !isGitHubAutomationRequest(authorized.instruction) &&
          !isGitHubDevelopmentRequest(authorized.instruction) &&
          isLarkResponderText(authorized.instruction)
        ? {
            memberId: pilot.memberId,
            groupChatId: pilot.groupChatId,
            idempotencyKey: message.invocation.idempotencyKey,
            canAccept,
          }
        : undefined;
    if (!canAccept()) return;
    const chatReply =
      !attachmentRequest &&
      !command &&
      (message.messageType === 'text' || message.messageType === 'post') &&
      (message.parentMessageId ||
        (message.chatType === 'group' && message.rootMessageId))
        ? {
            allowedGroupChatIds: configuration.allowedGroupChatIds,
            analysisRepository: configuration.analysisRepository,
            // 只有解析到已在运行的原任务后，回复关系才可沿用那次任务的权限。
            codeReply: codeReply(message, authorized.instruction),
            codexPilot: pilot && {
              memberId: pilot.memberId,
              groupChatId: pilot.groupChatId,
            },
            rootMessageId: message.rootMessageId,
            parentMessageId: message.parentMessageId,
            canAccept,
          }
        : undefined;
    const persisted = await dependencies
      .createOrGetLarkMessage(prisma, {
        authorized,
        anchor: message.anchor,
        senderOpenId: message.senderOpenId,
        chatType: message.chatType,
        mentions: message.mentions,
        responder,
        chatReply,
        ...(command && {
          controlTarget: {
            officeOnly: officeControlOnly,
            parentMessageId: message.parentMessageId,
          },
        }),
        conversationEnabled: configuration.conversationEnabled,
        repositoryAnalysisEnabled: configuration.repositoryAnalysisEnabled,
        githubAutomationGroup:
          message.chatType === 'group' &&
          Boolean(configuration.githubAutomation),
        attachments: message.attachments,
        attachmentCipher: configuration.attachmentCipher,
      })
      .catch((error: unknown) => {
        if (error instanceof OfficeControlUnavailable) return null;
        if (!responder) throw error;
        if (error instanceof LarkMessageAdmissionRejected) {
          reportRejected('feishu_codex_admission_rejected');
          return null;
        }
        reportRejected('feishu_codex_admission_failed');
        throw new Error('FEISHU_CODEX_ADMISSION_FAILED');
      });
    if (
      !persisted?.created ||
      policy === 'v2' ||
      (persisted.kind !== 'CHAT' && persisted.kind !== 'CONVERSATION') ||
      (message.messageType !== 'text' && message.messageType !== 'post') ||
      !canAccept()
    )
      return;

    // 受理已提交。SDK 等待 handle 返回才确认收件，不能让归属观察中的仓库查询阻塞确认。
    const automation = configuration.githubAutomation;
    void dependencies
      .resolveLarkActiveTask(prisma, {
        ...messageScope,
        allowedGroupChatIds: configuration.allowedGroupChatIds,
        invocationId: persisted.invocationId,
        larkMessageId: persisted.larkMessageId,
        actorId: authorized.actorId,
        conversationKey: authorized.conversationKey,
        senderOpenId: message.senderOpenId,
        chatId: message.anchor.chatId,
        chatType: message.chatType,
        messageId: message.anchor.messageId,
        rootMessageId: message.rootMessageId,
        parentMessageId: message.parentMessageId,
        codexPilot: pilot && {
          memberId: pilot.memberId,
          groupChatId: pilot.groupChatId,
        },
        repository: automation && {
          repository: automation.repository,
          repositoryId: automation.repositoryId,
          readPermission: (identity) => {
            if (!canAccept()) throw new Error('LARK_INGRESS_LEASE_LOST');
            return automation.permissionReader.read(identity);
          },
        },
      })
      .catch(() => console.warn('Lark active task observation failed'));
  }

  return {
    handle,
    start: async () => {
      await configuration.client.start({
        onMessage: handle,
        onDocComment: (event) =>
          handleDocComment(prisma, configuration, event, canAccept),
        onCardAction: (event) =>
          handleLarkCardAction(prisma, configuration, event, canAccept),
      });
      if (configuration.client.inspectSubscriptions)
        void configuration.client
          .inspectSubscriptions()
          .then((missing) => {
            for (const event of missing)
              reportRejected('subscription_unconfirmed_' + event);
          })
          .catch(() => reportRejected('subscription_check_unavailable'));
    },
    close: () => configuration.client.close(),
  };
}
