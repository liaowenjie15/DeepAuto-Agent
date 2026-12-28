export type GitHubAutomationTarget =
  | {
      kind: 'PULL_REQUEST';
      repository: string;
      pullRequestNumber: number;
      instruction: string;
    }
  | {
      kind: 'NEW_PULL_REQUEST';
      repository: string;
      instruction: string;
    };

export type GitHubAutomationTargetParseResult =
  | { ok: true; target: GitHubAutomationTarget }
  | {
      ok: false;
      reason:
        | 'missing_url'
        | 'ambiguous_url'
        | 'invalid_url'
        | 'wrong_repository'
        | 'missing_instruction';
    };

const urlPattern = /https:\/\/github\.com\/[^\s<>()[\]{}，。；！？、]+/giu;
const anyUrl = /<?https?:\/\/[^\s<>()[\]{}，。；！？、]+>?/giu;
const githubContext = /\b(?:github|pr|pull requests?)\b|拉取请求|合并请求/iu;
const requestPrefix =
  /^(?:(?:请(?:你|帮我)?|帮我|帮忙|麻烦(?:你|帮我)?|能否|能不能|可以(?:帮我)?|please\b|(?:can|could|would) you\b)[\s，,]*)+/iu;
const directAction =
  /^(?:修复|修一下|修好|修正|改一下|修改|更新|新增|添加|增加|移除|删除|实现|优化|重构|审查|审核|提交|推送|创建|发起|开个|(?:fix|patch|change|update|add|remove|implement|refactor|review|approve|submit|push|create|open)\b)/iu;
const objectFirstAction =
  /^(?:为|给|把|将|在|按(?:照)?|根据)[^。！？；.!?\n]{1,80}(?:修复|修一下|改一下|修改|更新|新增|添加|增加|加上|移除|删除|实现|优化|重构|审查|提交|推送|创建)/iu;
const repositoryAction =
  /^(?:修复|修一下|修好|修正|改一下|重构|审查|审核|提交|推送|(?:按(?:照)?|根据)[^。！？；.!?\n]{0,80}(?:反馈|审查意见)[^。！？；.!?\n]{0,24}(?:改一下|修一下|修复)|(?:fix|patch|refactor|review|approve|push)\b)/iu;
const repositoryObject =
  /代码|分支|提交|测试|发布说明|\b(?:ci|commit|branch|tests?|code|changelog|readme|release notes)\b/iu;
const statusQuestion =
  /^(?:(?:修复|修改|更新|审查|审核|提交|推送|创建)(?:的?进度|的?状态|的?结果|建议|了吗|了没有|(?:成功|完成|完)了吗)|(?:review|build|push)\s+status\b)|为什么|(?:原因|目的|影响)是什么|怎么做|有必要吗|(?:有|产生|带来)什么影响|whether\b/iu;
const readOnlyRequest =
  /(?:^|[，,。；;\n])\s*(?:只读|只分析|仅分析|read[ -]only\b)|(?:不要|请勿|别|禁止|无需|不需要)(?:再|实际|直接)?\s*(?:执行|改代码|修改(?:代码)?|提交|推送|发布(?:审查|评论)?|写入|发(?:送|表)?评论)\s*(?=$|[，,。；;！？!?\n])|\b(?:do not|don't|must not|without)\s+(?:execute|modify|edit|commit|push|publish|post)(?:\s+(?:code|changes|comments?))?\s*(?=$|[,.;!?\n])/iu;
const feishuResourceAction =
  /^(?:创建|新建|新增|添加|更新|修改|删除|发起|发送|修复)\s*(?:[一这该][个张份条场]?\s*)?(?:飞书\s*)?(?:[^\s，,。！？：:；;]{0,12}(?:多维表格|云?文档|电子表格|数据表|知识库)|飞书消息|飞书日历|飞书任务|飞书会议|base\s*(?:数据表|表|记录|字段|视图)?|docx)(?=$|[\s，,。！？：:；;]|名为|叫)/iu;

function primaryGitHubRequest(instruction: string): string {
  return (
    instruction.split(
      /(?:[，,。；;]|\s+)\s*(?:参考|参照|作为参考|仅供参考|(?:for reference|see also)\b)/iu,
      1,
    )[0] ?? ''
  );
}

function actionText(primaryRequest: string) {
  const request = primaryRequest
    .replace(anyUrl, ' ')
    .replace(/^[\s:：,，;；]+/u, '')
    .replace(requestPrefix, '');
  const action = request.replace(
    /^(?:这|该)(?:个|条)?\s*(?:PR|拉取请求|合并请求)\s*/iu,
    '',
  );
  return { request, action };
}

export function isGitHubAutomationRequest(instruction: string): boolean {
  const primaryRequest = primaryGitHubRequest(instruction);
  const { request, action } = actionText(primaryRequest);
  const explicitGitHubContext = githubContext.test(request);
  if (!explicitGitHubContext && !primaryRequest.match(urlPattern)) return false;

  return (
    !feishuResourceAction.test(action) &&
    !statusQuestion.test(action) &&
    !readOnlyRequest.test(instruction) &&
    !readOnlyRequest.test(instruction.replace(urlPattern, ' ')) &&
    (directAction.test(action) || objectFirstAction.test(action)) &&
    (explicitGitHubContext ||
      repositoryAction.test(action) ||
      repositoryObject.test(action))
  );
}

function withoutTrailingPunctuation(url: string): string {
  return url.replace(/[.,;:!?]+$/u, '');
}

function parseTargetUrl(
  value: string,
):
  | { repository: string; kind: 'PULL_REQUEST'; pullRequestNumber: number }
  | { repository: string; kind: 'NEW_PULL_REQUEST' }
  | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    url.username ||
    url.password ||
    url.port ||
    !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\/pull\/[1-9]\d*)?\/?(?:[?#].*)?$/iu.test(
      value,
    )
  )
    return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length === 2 && !url.search && !url.hash) {
    return { repository: `${parts[0]}/${parts[1]}`, kind: 'NEW_PULL_REQUEST' };
  }
  if (
    parts.length === 4 &&
    parts[2] === 'pull' &&
    /^\d+$/.test(parts[3] ?? '') &&
    Number.isSafeInteger(Number(parts[3])) &&
    Number(parts[3]) > 0 &&
    Number(parts[3]) <= 2147483647
  ) {
    return {
      repository: `${parts[0]}/${parts[1]}`,
      kind: 'PULL_REQUEST',
      pullRequestNumber: Number(parts[3]),
    };
  }
  return null;
}

export function parseGitHubAutomationTarget(
  instruction: string,
  allowedRepository: string,
): GitHubAutomationTargetParseResult {
  const urls = [...instruction.matchAll(urlPattern)].map((match) =>
    withoutTrailingPunctuation(match[0]),
  );
  if (
    urls.length > 1 ||
    (urls.length && (instruction.match(anyUrl)?.length ?? 0) > 1)
  )
    return { ok: false, reason: 'ambiguous_url' };
  if (!primaryGitHubRequest(instruction).match(urlPattern)) {
    return { ok: false, reason: 'missing_url' };
  }
  const target = parseTargetUrl(urls[0] ?? '');
  if (!target) return { ok: false, reason: 'invalid_url' };
  if (target.repository !== allowedRepository)
    return { ok: false, reason: 'wrong_repository' };
  const naturalLanguage = instruction
    .replace(`<${urls[0]}>`, ' ')
    .replace(urls[0] ?? '', ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!naturalLanguage) return { ok: false, reason: 'missing_instruction' };
  return {
    ok: true,
    target: { ...target, instruction: naturalLanguage },
  };
}

// 评审、咨询和发布评论沿用原入口。只有明确的开发动作才可以新建写入任务。
export function isSeparateGitHubRequest(instruction: string) {
  const { action } = actionText(primaryGitHubRequest(instruction));
  return (
    statusQuestion.test(action) ||
    readOnlyRequest.test(action) ||
    readOnlyRequest.test(instruction) ||
    /(?:不|不要|无需|禁止|请勿|先别)\s*(?:实际|直接)?(?:执行(?:代码)?(?:的)?修改|执行代码|改动?代码|修改代码|动代码|提交|推送|写入)|\b(?:no (?:edits?|code changes?|push)|do not (?:make changes|write))\b/iu.test(
      action,
    ) ||
    feishuResourceAction.test(action) ||
    /^(?:审查|评审|审核|查看|查询|分析|解释|总结|讨论|批准|合并|发(?:送|表)?评论|(?:review|approve|merge|comment|explain|analyze)\b)/iu.test(
      action,
    )
  );
}

export function isGitHubDevelopmentRequest(instruction: string) {
  const primary = primaryGitHubRequest(instruction);
  const { action } = actionText(primary);
  if (
    !primary.match(urlPattern) ||
    !action ||
    isSeparateGitHubRequest(instruction) ||
    /[?？]|(?:如何|怎么|是否|能否|建议|示例|先讨论|仅讨论|只评审|仅评审|不要动代码|方案|思路)|\b(?:review|approve|merge|comment|example)\b|审查|评审|审核|合并|发(?:送|表)?评论|(?:PR|pull request)\s*#?\s*\d+/iu.test(
      action,
    )
  )
    return false;
  return /^(?:(?:为|给|把|将|在|按(?:照)?|根据)[^。！？；.!?\n]{1,80})?(?:修复|修一下|修好|修正|改一下|修改|更新|新增|添加|增加|加上|移除|删除|实现|优化|重构|(?:fix|patch|change|update|add|remove|implement|refactor)\b)/iu.test(
    action,
  );
}

export function codeReplyTarget(instruction: string, repository: string) {
  if (
    /(?:换(?:到|成|个)?|切换到|转到|改到|改成|另(?:开|建)|另一个|其他)\s*(?:另一个|其他|新的?)?\s*(?:仓库|分支|PR|拉取请求)|(?:切换|改到|改用|推到|推送到|换到)\s*[\w./-]+\s*(?:仓库|分支)|\b(?:switch to|change target|another (?:branch|repo|pr))\b/iu.test(
      instruction,
    )
  )
    return 'invalid' as const;
  const urls = instruction.match(urlPattern);
  const pr = /\b(?:PR|pull request)\s*#?\s*([1-9]\d*)\b/iu;
  const ref = instruction.match(pr);
  if (!urls) {
    if (!ref) return undefined;
    const detail = instruction.replace(ref[0], ' ').trim();
    if (
      pr.test(detail) ||
      !Number.isSafeInteger(Number(ref[1])) ||
      Number(ref[1]) > 2147483647
    )
      return 'invalid' as const;
    return {
      repository,
      pullRequestNumber: Number(ref[1]),
      instruction: detail,
    };
  }
  // Actions 运行等只读链接保留各自的入口。
  if (!urls.some((value) => parseTargetUrl(withoutTrailingPunctuation(value))))
    return urls.some((value) =>
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:tree|pull)\//iu.test(value),
    )
      ? ('invalid' as const)
      : undefined;
  if (ref || urls.length !== 1 || instruction.match(anyUrl)?.length !== 1)
    return 'invalid' as const;
  const uri = withoutTrailingPunctuation(urls[0] ?? '');
  const target = parseTargetUrl(uri);
  if (!target || target.repository !== repository) return 'invalid' as const;
  return {
    repository: target.repository,
    pullRequestNumber:
      target.kind === 'PULL_REQUEST' ? target.pullRequestNumber : null,
    instruction: instruction
      .replace(anyUrl, ' ')
      .replace(/^[\s:：,，;；]+/u, '')
      .trim(),
  };
}
