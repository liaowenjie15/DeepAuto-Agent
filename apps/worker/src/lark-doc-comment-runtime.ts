import {
  type CommentCodeTarget,
  type CommentTask,
  claimDocComment,
  collaborationScope,
  commentTokenContext,
  conversationHash,
  createGitHubAuthorizationSnapshot,
  createLarkOAuthState,
  enqueueCommentPlan,
  getLarkUserAccessToken,
  getRetainedLarkOAuthScopes,
  type LarkTokenCipher,
  larkCommentReadScope,
  larkDocumentPermissionScope,
  type PrismaClient,
  prepareCommentPlan,
} from '@deepauto/db';
import type {
  GitHubMergeProvider,
  GitHubRepositoryPermissionReader,
} from '@deepauto/github';
import {
  type CollaborationClient,
  commentFileType,
  createLarkOAuthProvider,
  type DocumentEntry,
  type FeishuClient,
} from '@deepauto/lark';
import {
  chooseCommentRepository,
  type createCommentModel,
  isCommentCodeRequest,
  isProductProposal,
  safeCommentInput,
} from './lark-doc-intent';

type Dependencies = {
  workspaceId: string;
  appId: string;
  appSecret: string;
  tenantKey: string;
  redirectUri: string;
  botOpenId?: string;
  cipher: LarkTokenCipher;
  repository: string;
  repositoryId: string;
  planTtlMs: number;
  readBase: () => Promise<{ repositoryId: string; ref: string; sha: string }>;
  provider: GitHubMergeProvider;
  permissions: GitHubRepositoryPermissionReader;
  client: FeishuClient;
  collaboration: CollaborationClient;
  modelClient: ReturnType<typeof createCommentModel>;
};
const scopes = [larkCommentReadScope, larkDocumentPermissionScope];
type Channel = 'privateReply' | 'documentReply' | 'prompt' | 'progress';
function anchor(task: CommentTask) {
  if (!task.privateChatId || !task.rootMessageId)
    throw new Error('Missing private reply anchor');
  return {
    appId: task.appId,
    tenantKey: task.tenantKey,
    messageId: task.rootMessageId,
    chatId: task.privateChatId,
  };
}

export function deliveredPullRequest(
  repository: string,
  value: string | undefined,
) {
  if (!value) return null;
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/.exec(
      value,
    );
  return match &&
    match[1] === repository &&
    Number.isSafeInteger(Number(match[2]))
    ? Number(match[2])
    : null;
}

async function readCodeResult(db: PrismaClient, task: CommentTask) {
  const job = await db.job.findFirstOrThrow({
    where: {
      invocationId: task.invocationId,
      capabilityId: 'repository.change-pr.v1',
      invocation: {
        workspaceId: task.workspaceId,
        actorId: task.invocation.actorId,
        repositoryId: task.repositoryId,
        anchor: 'COMMENT',
      },
    },
    select: {
      status: true,
      currentAttemptNumber: true,
      attempts: {
        orderBy: { number: 'desc' },
        take: 1,
        select: {
          number: true,
          execution: {
            select: {
              status: true,
              artifacts: {
                where: { name: { in: ['PULL_REQUEST', 'COMMIT_SHA'] } },
              },
            },
          },
        },
      },
    },
  });
  const attempt = job.attempts[0];
  const artifacts = attempt?.execution?.artifacts;
  const url = artifacts?.find((item) => item.name === 'PULL_REQUEST')?.value;
  const commit = artifacts?.find((item) => item.name === 'COMMIT_SHA')?.value;
  const number = task.repository && deliveredPullRequest(task.repository, url);
  const success =
    job.status === 'COMPLETED' &&
    attempt?.number === job.currentAttemptNumber &&
    attempt.execution?.status === 'COMPLETED';
  if (
    number &&
    task.deliveryClaimedAt &&
    artifacts?.length === 2 &&
    commit &&
    /^[a-f0-9]{40}$/.test(commit) &&
    (task.pullRequestNumber === null || task.pullRequestNumber === number)
  ) {
    return {
      success,
      text: success
        ? `代码任务完成，已交付 PR。评审和 CI 以 GitHub 实际状态为准。\n${url}`
        : `任务未通过执行检查，请复核已产生的 PR。\n${url}`,
    };
  }
  const unchanged = success && !artifacts?.length && !task.deliveryClaimedAt;
  return {
    success: unchanged,
    text: unchanged
      ? '代码任务完成，没有需要交付的变更。'
      : '本次代码任务未能确认交付，请核对任务结果。',
  };
}

export async function processNextDocComment(
  db: PrismaClient,
  config: Dependencies,
) {
  const claimed = await claimDocComment(db, config);
  if (!claimed) return;
  const task: CommentTask = claimed;
  const { collaboration, client, cipher } = config;
  const { actorId } = task.invocation;
  const scope = collaborationScope(task);
  const where = { ...scope, id: task.id, claimedAt: task.claimedAt };
  const identity = { ...scope, actorId, expectedOpenId: task.senderOpenId };
  const oauth = createLarkOAuthProvider(config);
  const key = 'comment:' + task.deliveryDigest + ':';
  async function currentMember() {
    return db.workspaceMember.findFirst({
      where: {
        workspaceId: config.workspaceId,
        id: actorId,
        larkOpenId: task.senderOpenId,
        active: true,
      },
      select: { role: true, githubUserId: true },
    });
  }
  async function audit(action: string) {
    await db.auditEvent.create({
      data: {
        workspaceId: task.workspaceId,
        actorId,
        action: 'lark.comment_' + action,
        metadata: { invocationId: task.invocationId },
      },
    });
  }
  async function open(text: string) {
    if (task.opener === 'SENT') {
      anchor(task);
      return;
    }
    if (task.opener !== 'PENDING' || !(await currentMember()))
      throw new Error('Comment opener unavailable');
    await db.larkDocComment.update({
      where: { ...where, state: 'CLAIMED', opener: 'PENDING' },
      data: { opener: 'CLAIMED' },
    });
    await audit('opening_private_thread');
    const result = await collaboration.openThread(
      task.senderOpenId,
      text,
      key + 'opener',
    );
    const saved = await db.larkDocComment.update({
      where: { ...where, opener: 'CLAIMED', state: 'CLAIMED' },
      data: {
        opener: 'SENT',
        rootMessageId: result.messageId,
        privateChatId: result.chatId,
      },
    });
    task.rootMessageId = saved.rootMessageId;
    task.privateChatId = saved.privateChatId;
    task.opener = 'SENT';
  }
  async function send(
    channel: Channel,
    deliver: () => Promise<unknown>,
    claimed = false,
  ) {
    if (!claimed) {
      const won = await db.larkDocComment.updateMany({
        where: { ...where, state: 'CLAIMED', [channel]: 'PENDING' },
        data: { [channel]: 'CLAIMED' },
      });
      if (!won.count) return;
    }
    let result: 'UNKNOWN' | 'SENT' | 'SKIPPED' = 'UNKNOWN';
    try {
      if (!(await currentMember())) result = 'SKIPPED';
      else {
        await audit(channel + '_claimed');
        await deliver();
        result = 'SENT';
      }
    } catch {
      result = 'UNKNOWN';
    }
    await db.$transaction(async (tx) => {
      await tx.larkDocComment.update({
        where: { ...where, [channel]: 'CLAIMED' },
        data: { [channel]: result },
      });
      await tx.auditEvent.create({
        data: {
          workspaceId: task.workspaceId,
          actorId,
          action: 'lark.comment_delivery',
          metadata: { invocationId: task.invocationId, channel, result },
        },
      });
    });
  }
  const privateText = (channel: Channel, text: string, claimed = false) =>
    send(
      channel,
      () =>
        client.reply(
          anchor(task),
          text,
          key +
            channel +
            (channel === 'prompt' && task.repository ? ':selected' : ''),
        ),
      claimed,
    );
  let entry: DocumentEntry | undefined;
  let verifiedDigest: string | undefined;
  let finishing = false;
  const mentionDigest = (text: string) =>
    conversationHash([task.fileDigest, task.commentId, task.replyId, text]);
  const userToken = () =>
    getLarkUserAccessToken(db, {
      ...identity,
      cipher,
      requiredScopes: scopes,
      refresh: oauth.refresh,
    });
  async function finish(success: boolean, text: string) {
    finishing = true;
    const target = entry;
    const expected = verifiedDigest;
    if (expected && target) {
      await send('documentReply', async () => {
        const current = await userToken();
        if (!current) throw new Error('Comment permission missing');
        const latest = await collaboration.readMention(target, current);
        if (!latest || mentionDigest(latest.text) !== expected)
          throw new Error('Comment no longer available');
        await collaboration.replyInDocument(target, current, success);
      });
    }
    if (task.opener === 'SENT') await privateText('privateReply', text);
    await db.$transaction(async (tx) => {
      await tx.larkDocComment.update({
        where: { ...where, state: 'CLAIMED' },
        data: {
          state: success ? 'COMPLETED' : 'FAILED',
          ...(!expected ? { documentReply: 'SKIPPED' as const } : {}),
          ...(task.opener !== 'SENT'
            ? { privateReply: 'SKIPPED' as const }
            : {}),
        },
      });
      const plan = await tx.conversationPlan.findUnique({
        where: { sourceInvocationId: task.invocationId },
      });
      if (plan && plan.source === 'DOC_COMMENT') {
        const state =
          plan.state === 'EXECUTION_QUEUED' ? 'CLOSED' : 'INVALIDATED';
        await tx.conversationPlan.update({
          where: { id: plan.id },
          data: { state },
        });
        await tx.conversationContext.update({
          where: { id: plan.contextId },
          data: { phase: state },
        });
      }
      await tx.auditEvent.create({
        data: {
          workspaceId: task.workspaceId,
          actorId,
          action: 'lark.comment_finished',
          metadata: { invocationId: task.invocationId, success },
        },
      });
    });
  }
  try {
    const member = await currentMember();
    if (
      !member ||
      task.invocation.workspaceId !== config.workspaceId ||
      task.senderOpenId === task.botOpenId ||
      (config.botOpenId && task.botOpenId !== config.botOpenId)
    )
      return await finish(false, '当前成员或应用不可用。');
    if (
      task.state !== 'WAITING_PR' &&
      task.expiresAt &&
      task.expiresAt <= new Date()
    )
      return await finish(
        false,
        task.state === 'WAITING_CONFIRMATION' &&
          (await db.conversationPlan.findFirst({
            where: {
              sourceInvocationId: task.invocationId,
              source: 'DOC_COMMENT',
              state: 'INVALIDATED',
            },
            select: { id: true },
          }))
          ? '本次评论方案已取消，没有启动代码任务。'
          : '本次评论请求已过期，请在评论区重新 @ 机器人。',
      );
    const access = await userToken();
    if (!access) {
      if (task.state === 'WAITING_PR')
        return await finish(
          false,
          '代码任务已结束，当前评论授权不可用。请通过 GitHub 核对交付状态。',
        );
      const required = [
        ...new Set([
          ...(await getRetainedLarkOAuthScopes(db, identity)),
          ...scopes,
          'offline_access',
        ]),
      ];
      const state = await createLarkOAuthState(db, {
        ...identity,
        scopes: required,
      });
      await open('已收到评论提醒。');
      return await finish(
        false,
        '读取评论需要本人授权。请在授权后重新 @ 机器人。\n' +
          oauth.authorizationUrl(state, required),
      );
    }
    entry = {
      fileType: commentFileType.parse(task.fileType),
      fileToken: cipher.decrypt(
        task.fileTokenEncrypted,
        commentTokenContext(task),
      ),
      commentId: task.commentId,
      replyId: task.replyId,
      senderOpenId: task.senderOpenId,
      botOpenId: task.botOpenId,
    };
    await audit('reading');
    const mention = await collaboration.readMention(entry, access);
    if (!mention || !safeCommentInput(mention.text)) {
      await open('已收到评论提醒。');
      return await finish(
        false,
        task.state === 'WAITING_PR'
          ? '代码任务已结束，原评论或权限已变化。请通过 GitHub 核对交付状态。'
          : '无法确认当前 @ 条目、作者或内容权限，未继续处理。',
      );
    }
    const { text } = mention;
    const digest = mentionDigest(text);
    if (task.contentDigest && task.contentDigest !== digest)
      return await finish(
        false,
        task.state === 'WAITING_PR'
          ? '代码任务已结束，原评论已更改。请通过 GitHub 核对交付状态。'
          : '原评论已更改，请重新发起请求。',
      );
    verifiedDigest = digest;
    await open('已收到你在评论中的 @，进度和详细结果将发在本私聊话题。');
    if (task.state === 'WAITING_PR') {
      const outcome = await readCodeResult(db, task);
      return await finish(outcome.success, outcome.text);
    }
    if (!isCommentCodeRequest(text)) {
      await audit('answer_requested');
      return await finish(
        true,
        await config.modelClient.answer(text, mention.quote),
      );
    }
    if (!member.githubUserId || member.role === 'MEMBER')
      return await finish(
        false,
        '代码任务需要工作区操作权限及 GitHub 身份绑定。',
      );
    const rows = await db.workspaceRepository.findMany({
      where: { workspaceId: scope.workspaceId, enabled: true },
      select: { providerRepositoryId: true, repositoryFullName: true },
    });
    const target = chooseCommentRepository(
      text,
      rows.map((row) => ({
        repositoryId: row.providerRepositoryId,
        repository:
          row.repositoryFullName ??
          (row.providerRepositoryId === config.repositoryId
            ? config.repository
            : null),
      })),
      task.repository,
    );
    if (target.kind === 'deny')
      return await finish(
        false,
        '无法确认唯一授权目标，请在评论中给出准确的仓库或已有 PR 链接。',
      );
    if (target.kind === 'ask') {
      await db.larkDocComment.update({
        where: { ...where, state: 'CLAIMED', prompt: 'PENDING' },
        data: {
          state: 'WAITING_REPOSITORY',
          prompt: 'CLAIMED',
          contentDigest: digest,
          expiresAt: new Date(Date.now() + config.planTtlMs),
        },
      });
      return await privateText(
        'prompt',
        '当前工作区有多个仓库。请在本话题回复仓库全名（如 team/project）或仓库链接。',
        true,
      );
    }
    if (target.repositoryId !== config.repositoryId) {
      await db.larkDocComment.update({
        where: { ...where, state: 'CLAIMED' },
        data: {
          state: 'QUEUED',
          repository: target.repository,
          repositoryId: target.repositoryId,
          contentDigest: digest,
          expiresAt: task.expiresAt ?? new Date(Date.now() + config.planTtlMs),
        },
      });
      return;
    }
    if (target.repository !== config.repository)
      return await finish(false, '仓库配置不一致，请联系管理员核对。');
    const grant = await createGitHubAuthorizationSnapshot(db, {
      workspaceId: scope.workspaceId,
      actorId,
      expectedLarkOpenId: task.senderOpenId,
      repository: target.repository,
      repositoryId: target.repositoryId,
      readPermission: (identity) => config.permissions.read(identity),
    });
    if (!grant)
      return await finish(
        false,
        '当前 GitHub 绑定或仓库写权限无法确认，未创建任务。',
      );
    let bound: CommentCodeTarget;
    if (target.number) {
      const pr = await config.provider.inspectEditable(target.number);
      bound = {
        repository: target.repository,
        repositoryId: target.repositoryId,
        pullRequestNumber: target.number,
        headSha: pr.headSha,
        headRef: pr.headRef,
        baseSha: pr.baseSha,
      };
    } else {
      const base = await config.readBase();
      if (base.repositoryId !== target.repositoryId || base.ref !== 'main')
        throw new Error('Invalid repository base');
      bound = {
        repository: target.repository,
        repositoryId: target.repositoryId,
        pullRequestNumber: null,
        headSha: null,
        headRef: null,
        baseSha: base.sha,
      };
    }
    const planInput = {
      cipher,
      target: bound,
      authorizationId: grant.id,
      contentDigest: digest,
    };
    if (task.confirmationId) {
      await enqueueCommentPlan(db, task, planInput);
      return await privateText(
        'progress',
        '已确认方案，代码任务已入队。交付后将自动启动评审。',
        true,
      );
    }
    await audit('plan_requested');
    const draft = await config.modelClient.plan(text);
    const prompt = await prepareCommentPlan(db, task, {
      ...planInput,
      ...draft,
      planTtlMs: config.planTtlMs,
      productChange: isProductProposal(text),
    });
    await privateText('prompt', prompt, true);
  } catch {
    // 终态或回执落库结果不明时留待过期回收，避免再次投递或覆盖业务结论。
    if (finishing) throw new Error('Comment settlement unconfirmed');
    const current = await db.larkDocComment.findFirst({
      where,
      select: { state: true, opener: true },
    });
    if (current?.state === 'CLAIMED' && current.opener !== 'CLAIMED') {
      if (current.opener === 'PENDING') await open('已收到评论提醒。');
      return finish(
        false,
        task.state === 'WAITING_PR'
          ? '未能确认代码任务的交付结果，请通过 GitHub 核对。'
          : '本次请求未完成。请核对授权、评论和目标版本后重新发起。',
      );
    }
    if (current?.opener === 'CLAIMED')
      await db.larkDocComment.updateMany({
        where: { ...where, state: 'CLAIMED', opener: 'CLAIMED' },
        data: { state: 'UNKNOWN', opener: 'UNKNOWN' },
      });
    await audit('processing_uncertain');
  }
}
