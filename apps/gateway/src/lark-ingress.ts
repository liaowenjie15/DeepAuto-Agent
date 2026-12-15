import type { PrismaClient } from '@deepauto/db';
import {
  authorizeInboundInvocation,
  createGitHubAuthorizationSnapshot,
  createOrGetGitHubAutomationRequest,
  createOrGetLarkMessage,
  getActiveGitHubIdentityBinding,
  isLarkRepositoryAnalysisInstruction,
} from '@deepauto/db';
import type {
  GitHubOAuthProvider,
  GitHubRepositoryPermissionReader,
} from '@deepauto/github';
import { type FeishuClient, parseLarkSdkMessage } from '@deepauto/lark';
import {
  type GitHubAutomationTargetParseResult,
  isGitHubAutomationRequest,
  parseGitHubAutomationTarget,
} from './github-automation-target';
import { createGitHubOAuthBindingUrl } from './github-oauth';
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
  attachmentsEnabled?: boolean;
  attachmentCipher?: import('@deepauto/db').LarkTokenCipher;
  codexPilot?: {
    memberId: string;
    groupChatId: string;
    texts: readonly string[];
  };
  githubAutomation?: {
    repository: string;
    repositoryId: string;
    permissionReader: GitHubRepositoryPermissionReader;
    oauthProvider: GitHubOAuthProvider;
  };
};

export type LarkIngressDependencies = {
  authorizeInboundInvocation: typeof authorizeInboundInvocation;
  createOrGetLarkMessage: typeof createOrGetLarkMessage;
  getActiveGitHubIdentityBinding: typeof getActiveGitHubIdentityBinding;
  createGitHubAuthorizationSnapshot: typeof createGitHubAuthorizationSnapshot;
  createOrGetGitHubAutomationRequest: typeof createOrGetGitHubAutomationRequest;
  createGitHubOAuthBindingUrl: typeof createGitHubOAuthBindingUrl;
  parseGitHubAutomationTarget: typeof parseGitHubAutomationTarget;
  parseLarkSdkMessage: typeof parseLarkSdkMessage;
};

const defaultDependencies: LarkIngressDependencies = {
  authorizeInboundInvocation,
  createOrGetLarkMessage,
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

  async function handleGitHubAutomation(
    message: NonNullable<ReturnType<typeof dependencies.parseLarkSdkMessage>>,
    authorized: Awaited<
      ReturnType<typeof dependencies.authorizeInboundInvocation>
    >,
  ): Promise<boolean> {
    const automation = configuration.githubAutomation;
    if (!automation || !authorized) return false;

    const direct = message.chatType === 'p2p';
    if (
      direct
        ? !/github\.com/iu.test(authorized.instruction)
        : !isGitHubAutomationRequest(authorized.instruction)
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
    try {
      const persisted = await dependencies.createOrGetLarkMessage(prisma, {
        ...route,
        githubAutomation: 'reserve',
      });
      if (persisted.kind !== 'GITHUB_AUTOMATION') return true;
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
      const persisted = await dependencies.createOrGetLarkMessage(prisma, {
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

  async function handle(event: unknown): Promise<void> {
    if (!canAccept()) return;
    const message = dependencies.parseLarkSdkMessage(
      event,
      configuration,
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
    if (!authorized) {
      reportRejected('unauthorized_member');
      return;
    }

    const attachmentRequest =
      Boolean(message.attachments?.length) ||
      /^\/(?:attachment|artifact)(?:\s|$)/i.test(authorized.instruction);
    if (attachmentRequest && !configuration.attachmentsEnabled) return;

    const command = parseLarkTaskControlCommand(authorized.instruction);
    const pilot = configuration.codexPilot;
    const plainText = message.plainText;
    if (
      pilot &&
      !attachmentRequest &&
      !command &&
      !isLarkRepositoryAnalysisInstruction(authorized.instruction) &&
      authorized.workspaceId === configuration.workspaceId &&
      authorized.actorId === pilot.memberId &&
      (message.chatType === 'p2p' ||
        message.anchor.chatId === pilot.groupChatId) &&
      plainText !== undefined &&
      authorized.instruction === plainText &&
      pilot.texts.includes(plainText)
    ) {
      await dependencies.createOrGetLarkMessage(prisma, {
        authorized,
        anchor: message.anchor,
        senderOpenId: message.senderOpenId,
        chatType: message.chatType,
        codexFeishu: { idempotencyKey: message.invocation.idempotencyKey },
      });
      return;
    }
    if (configuration.taskControlEnabled === false && command) return;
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
      !attachmentRequest &&
      !command &&
      (await handleGitHubAutomation(message, authorized))
    )
      return;

    await dependencies.createOrGetLarkMessage(prisma, {
      authorized,
      anchor: message.anchor,
      senderOpenId: message.senderOpenId,
      chatType: message.chatType,
      conversationEnabled: configuration.conversationEnabled,
      repositoryAnalysisEnabled: configuration.repositoryAnalysisEnabled,
      githubAutomationGroup:
        message.chatType === 'group' && Boolean(configuration.githubAutomation),
      attachments: message.attachments,
      attachmentCipher: configuration.attachmentCipher,
    });
  }

  return {
    handle,
    start: () => configuration.client.start(handle),
    close: () => configuration.client.close(),
  };
}
