import {
  officeControl,
  officeRunLimits,
  officeScopeGroups,
} from '@deepauto/contracts';
import {
  beginOfficeRead,
  type ClaimedLarkMessage,
  type ClaimedOfficeRun,
  claimOfficeResult,
  finishOfficeNotice,
  larkRefreshInProgress,
  lookupLarkTeamMembers,
  type OfficeOwner,
  officeManagement,
  officeRoute,
  type PrismaClient,
  settleOfficeResult,
} from '@deepauto/db';
import { type FeishuClient, LarkDeliveryRejected } from '@deepauto/lark';
import { isLarkBaseCreationPlan } from './lark-base-cli';
import { parseLarkBaseFieldRequest } from './lark-base-request';
import type { LarkChatConfiguration } from './lark-chat-agent';
import { waitForLarkDelivery } from './lark-delivery';
import {
  classifyOfficeRequest,
  type OfficeIntent,
  officeSafeText,
} from './lark-office-agent';
import {
  memberIssue,
  memberLookups,
  mentionsAccountedFor,
} from './lark-office-plan';
import { type OfficeServices, searchOffice } from './lark-office-search';

function link(
  services: OfficeServices,
  state: string,
  scopes: string[],
  resume: boolean,
) {
  const next = resume
    ? '完成后会继续本次只读查询。'
    : '完成后可以直接告诉我想查询什么。';
  return (
    '请在 5 分钟内用当前飞书账号授权 DeepAuto 按需检索你有权访问的办公资料，包含群聊和一对一消息。相关资料仅用于当前模型回复。' +
    next +
    '\n' +
    services.oauth.authorizationUrl(state, scopes)
  );
}
type Control = NonNullable<ReturnType<typeof officeControl>>;

// 现有控制协议和明确的单独写入仍由原链路校验。时间条件中的「修改过」「新建的」
// 不表示写入，混合请求交给只读分类器判断，检索 Agent 没有任何写工具。
function reservedRequest(text: string, pilot: boolean) {
  const request = text.trim();
  if (
    /^(?:\/|授权新增字段|确认删除|确认创建|建表状态|按方案执行|分析仓库\s|分析代码\s)/u.test(
      request,
    ) ||
    /^(?:确认(?:创建|执行)?|继续(?:创建|执行)|取消建表|执行吧|开始执行)(?:\s*v\d+)?[。！!]?$/iu.test(
      request,
    )
  )
    return true;
  if (isLarkBaseCreationPlan(request)) return true;
  if (pilot && parseLarkBaseFieldRequest(request)?.request) return true;
  const action = request.replace(
    /^(?:(?:请|帮我|帮忙|麻烦你|为我|直接|现在|立即)\s*)+/u,
    '',
  );
  if (/[，,；;\n]|[。！？].+|(?:然后|但|再查|只看|只查|改查)/u.test(action))
    return false;
  if (
    /^(?:不要|无需|不用|禁止|别|勿|不需要)(?:实际|真的|帮我)?(?:搜索|检索|读取|访问|查)/u.test(
      action,
    )
  )
    return true;
  return /^(?:创建|新建|新增|添加|删除|更新|修改|追加|写入|移除|发起|提交)\s*(?:一[个张份条])?(?:飞书)?(?:多维表格|文档|数据表|字段|记录|代码|PR\b|pull request\b|base\b|https?:\/\/)/iu.test(
    action,
  );
}

async function manage(
  db: PrismaClient,
  owner: OfficeOwner,
  command: Control,
  services: OfficeServices,
) {
  if (owner.chatType !== 'p2p') return '请在与机器人的私聊中管理飞书授权。';
  const result = await officeManagement(db, owner, command);
  switch (result.kind) {
    case 'denied':
      return '仅工作区管理员可以管理办公检索。';
    case 'native':
      return result.enabled
        ? '已允许本工作区的飞书请求在 GitHub 托管的临时环境中执行。个人读取仍需本人只读授权。'
        : '已停止新的云端执行，已受理的任务按原版本收尾。';
    case 'invalid_budget':
      return '请按「设置飞书办公检索预算 90分钟 300步 输入1000000 输出50000」填写。不能超过示例中的上限，需保留汇总预算。';
    case 'budget': {
      const b = result.budget;
      return `新受理的办公检索每次最多 ${b.minutes} 分钟、${b.steps} 步，累计输入 ${b.inputTokens}、输出 ${b.outputTokens} token。运行中的任务沿用原预算。`;
    }
    case 'policy':
      return result.enabled
        ? '已开启本工作区的飞书办公检索。首次检索时会私聊引导本人授权。'
        : '已关闭本工作区的飞书办公检索。';
    case 'disabled':
      return '工作区尚未开启办公检索，请联系管理员。';
    case 'revoked':
      return '已解除本应用的办公检索授权，清除追问引用并停止待处理的查询。单独授权的写入和文档评论不受影响。';
    case 'authorization':
      return link(services, result.state, result.scopes, false);
    case 'status': {
      const c = result.connection;
      const policy = result.enabled ? '已开启' : '未开启';
      if (!c?.officeRead)
        return (
          '工作区办公检索' +
          policy +
          '。你尚未授权办公检索，可发送「授权飞书」。'
        );
      if (c.refreshUncertainAt && larkRefreshInProgress(c.refreshUncertainAt))
        return `工作区办公检索${policy}。正在确认授权刷新结果，请稍后查看状态。`;
      if (c.refreshUncertainAt || c.refreshExpiresAt <= new Date())
        return `工作区办公检索${policy}。请发送「重新授权飞书」更新连接。`;
      const rows = Object.entries(officeScopeGroups).map(([domain, scopes]) => {
        const n = scopes.filter((scope) => c.scopes.includes(scope)).length;
        return `${domain}　${n}/${scopes.length}`;
      });
      return (
        '工作区办公检索' +
        policy +
        '。以下为实际获得的只读权限数，部分权限可互相替代，具体资料仍以飞书当前权限为准。\n' +
        rows.join('\n') +
        '\n可发送「补充飞书授权」或「解除飞书授权」。'
      );
    }
  }
}

async function memberReply(
  db: PrismaClient,
  owner: OfficeOwner,
  message: ClaimedLarkMessage,
  query: OfficeIntent,
) {
  const mentions = message.mentions ?? [];
  if (!mentionsAccountedFor(message.instruction, mentions, query.targets))
    return '无法核实提及的成员，请重新 @ 对方。';
  const lookups = memberLookups(
    query.targets,
    message.instruction,
    owner.expectedOpenId,
    mentions,
  );
  if (!lookups?.length)
    return '请提供完整姓名、GitHub 登录名，或直接 @ 要查询的成员。';
  const results = await lookupLarkTeamMembers(
    db,
    owner,
    message.instruction,
    lookups,
  );
  const issue = memberIssue(results);
  if (issue) return issue;
  const lines: string[] = [];
  for (const result of results) {
    if (result.status !== 'matched') continue;
    const { name, githubLogin } = result.member;
    const label = name || '姓名未登记';
    if (query.requestedField === 'name') {
      lines.push(label);
    } else {
      lines.push(
        githubLogin
          ? `${label} 的 GitHub 登录名是 ${githubLogin}`
          : `${label} 暂无有效的 GitHub 绑定`,
      );
    }
  }
  const text = lines.join('\n');
  if (
    !officeSafeText(text) ||
    /<at\b|<img\b|<script\b/i.test(text) ||
    text.length > 3300
  )
    return '成员资料无法安全展示，请联系管理员核对登记信息。';
  return text;
}

export async function processOfficeMessage(
  db: PrismaClient,
  config: LarkChatConfiguration,
  services: OfficeServices | undefined,
  client: Pick<FeishuClient, 'reply'>,
  message: ClaimedLarkMessage,
): Promise<'handled' | { text: string } | null> {
  if (message.kind !== 'CHAT' && message.kind !== 'CONVERSATION') return null;
  if (message.officeRead && !services)
    throw new Error('Office search unavailable');
  const {
    anchor,
    instruction,
    invocationId,
    workspaceId,
    conversationKey,
    actorId,
    senderOpenId,
    chatType,
  } = message;
  if (
    config.workspaceId !== workspaceId ||
    anchor.appId !== config.appId ||
    anchor.tenantKey !== config.tenantKey
  )
    throw new Error('Lark workspace mismatch');
  const owner: OfficeOwner = {
    workspaceId,
    conversationKey,
    invocationId,
    actorId,
    expectedOpenId: senderOpenId,
    chatType,
    chatId: anchor.chatId,
    appId: config.appId,
    tenantKey: config.tenantKey,
    allowedGroupChatIds: config.allowedGroupChatIds ?? [],
  };
  const control = officeControl(instruction);
  if (control && !message.officeRead)
    return services
      ? { text: await manage(db, owner, control, services) }
      : null;
  if (
    !message.officeRead &&
    reservedRequest(
      instruction,
      chatType === 'group' && config.baseCliPilot?.chatId === anchor.chatId,
    )
  )
    return null;
  const route = services ? await officeRoute(db, owner, instruction) : null;
  if (!route) {
    if (message.officeRead) throw new Error('Office search disabled');
    // 未开办公检索时，只有明确的人员问题需要额外分类，普通问答和原有命令保持原路径。
    if (
      !message.mentions?.length &&
      !/谁|叫什[么麼]|名字|姓名|成员|同事|账号|帐号|登录名|github|找人|查一下|查查|查下|查询|帮我找|@_user_|\bwho\b/iu.test(
        instruction,
      )
    )
      return null;
  }
  if (!officeSafeText(instruction) || Buffer.byteLength(instruction) > 12000)
    return {
      text: '当前请求包含敏感信息或超出输入限制，请移除敏感信息或缩小范围。',
    };
  let followup = route?.followup === true;
  if (!route?.resume) {
    const query = await classifyOfficeRequest(
      config,
      instruction,
      followup,
    ).catch(() => null);
    if (!query)
      return {
        text: '暂时无法判断这条请求需要查询哪些资料，本次未执行，请稍后重新提问。',
      };
    if (query.intent === 'member_lookup')
      return { text: await memberReply(db, owner, message, query) };
    if (query.intent === 'other') return null;
    followup = query.intent === 'followup';
  }
  if (!route || !services) return null;
  if (followup && !route.followup)
    return {
      text: '没有与本次请求匹配的有效资料引用，请说明需要查询的主题或重新发链接。',
    };
  const started = await beginOfficeRead(db, owner, instruction, followup);
  if (started.kind === 'expired')
    throw new Error('Office authorization expired');
  if (started.kind === 'wait') {
    const { noticeId } = started;
    const text = link(services, started.state, started.scopes, true);
    let sent: string | undefined;
    try {
      const key = `office-auth:${noticeId}`;
      sent =
        chatType === 'p2p'
          ? await waitForLarkDelivery(client.reply(anchor, text, key))
          : (
              await waitForLarkDelivery(
                services.direct(senderOpenId, text, key),
              )
            )?.messageId;
    } finally {
      await finishOfficeNotice(db, owner, noticeId, sent);
    }
    return 'handled';
  }
  // 提交后即移交。即使此处进程退出，办公队列扫描也能从已提交的待调度记录恢复。
  services.wake?.();
  return 'handled';
}

export async function executeOfficeRead(
  db: PrismaClient,
  config: LarkChatConfiguration,
  services: OfficeServices,
  client: Pick<FeishuClient, 'reply'>,
  run: ClaimedOfficeRun,
  signal: AbortSignal,
) {
  const { request, followup, instruction } = run;
  const {
    invocationId,
    expectedOpenId: senderOpenId,
    chatType,
    chatId,
    appId,
    tenantKey,
  } = request;
  const result = await searchOffice(
    db,
    config,
    services,
    run,
    instruction,
    followup,
    signal,
  );
  signal.throwIfAborted();

  const direct = chatType === 'group' && result.privateOnly;
  if (
    request.lease.deadlineAt.getTime() - Date.now() <=
    officeRunLimits.deliveryMs
  )
    throw new DOMException('Office delivery deadline passed', 'TimeoutError');
  const original = await claimOfficeResult(
    db,
    request,
    direct ? 'private' : 'original',
    result.required,
    result.coverage,
  );
  let sent: { replyId: string; directChatId?: string } | undefined;
  let rejected = false;
  const key = `office-result:${invocationId}`;
  try {
    if (request.lease.deadlineAt.getTime() <= Date.now() || signal.aborted) {
      rejected = true;
      return;
    }
    if (direct) {
      const receipt = await waitForLarkDelivery(
        services.direct(senderOpenId, result.text, key),
      );
      if (receipt?.messageId && receipt.chatId && receipt.chatId !== chatId)
        sent = { replyId: receipt.messageId, directChatId: receipt.chatId };
    } else {
      const replyId = await waitForLarkDelivery(
        client.reply(
          { appId, tenantKey, chatId, messageId: original },
          result.text,
          key,
          true,
        ),
      );
      if (replyId) sent = { replyId };
    }
  } catch (error) {
    if (!(error instanceof LarkDeliveryRejected)) throw error;
    rejected = true;
  } finally {
    await settleOfficeResult(
      db,
      request,
      config.cipher,
      rejected
        ? 'REJECTED'
        : sent && {
            ...sent,
            references: result.references,
            topic: result.topic,
          },
    );
  }
}
