import { createHash } from 'node:crypto';
import {
  officeRunLimits as limits,
  officeScopeGroups,
} from '@deepauto/contracts';
import {
  type ClaimedOfficeRun,
  checkOfficeRead,
  finishOfficeSupplements,
  getLarkUserAccessToken,
  type LarkMention,
  type LarkTokenCipher,
  OfficeBudgetExhausted,
  type OfficeCoverage,
  officeHistory,
  type PrismaClient,
  recordOfficeRead,
  rejectNativeIdentity,
  reportOfficeCoverage,
  resolveTeamMembers,
  takeOfficeSupplements,
} from '@deepauto/db';
import {
  type createLarkOAuthProvider,
  type OfficeCliResult,
  type OfficeQuery,
  type OfficeReader,
  OfficeReadOversize,
  type OfficeResource,
  officeQueryBytes,
  requiredOfficeScopes,
  sharedOfficeResource,
} from '@deepauto/lark';
import { z } from 'zod';
import {
  createOfficeAgent,
  estimatedOfficeInput,
  OfficeModelFailure,
  type OfficeNotes,
  officeSafeText,
} from './lark-office-agent';
import {
  applyOfficePeople,
  boundOfficeQuery,
  createOfficeCoverage,
  emptyOfficePage,
  inOfficeWindow,
  memberReferences,
  memberSearchCommand,
  mentionsAccountedFor,
  normalizeOfficePlan,
  type OfficePlan,
  officeEvidence,
  officeWindow,
  openingOfficeQueries,
  resolveOfficePeople,
} from './lark-office-plan';

type OfficeOAuth = ReturnType<typeof createLarkOAuthProvider>;
export class OfficeIdentityChanged extends Error {}
export class OfficeAuthorizationUnavailable extends Error {}
class OfficeMemberClarification extends Error {}
export type OfficeServices = {
  wake?: () => void;
  reader: OfficeReader;
  oauth: OfficeOAuth;
  direct: (
    openId: string,
    text: string,
    key: string,
  ) => Promise<{ messageId: string; chatId: string }>;
};

type SearchConfig = {
  cipher: LarkTokenCipher;
  model: string;
  apiKey: string;
  responsesUrl: string;
};
type SearchResult = {
  coverage: OfficeCoverage;
  text: string;
  privateOnly: boolean;
  required: string[];
  references?: string;
  topic?: string;
};

const identifier = z.string().regex(/^[a-zA-Z0-9_][A-Za-z0-9_.@+-]{0,190}$/);
const locator = z.strictObject({
  type: z.enum([
    'doc',
    'wiki',
    'spreadsheet',
    'base',
    'table',
    'record',
    'sheet',
    'chat',
    'message',
    'thread',
    'user',
    'meeting',
    'note',
    'minute',
    'calendar',
    'event',
    'task',
    'tasklist',
    'space',
  ]),
  id: identifier,
});
const locators = z.array(locator).max(60);
const references = z.union([
  locators.transform((resources) => ({ resources, people: [] })),
  z.strictObject({ resources: locators, people: memberReferences }),
]);
type Locator = z.infer<typeof locator>;
const keys = new Map<string, Locator['type']>([
  ['doc', 'doc'],
  ['document_id', 'doc'],
  ['doc_token', 'doc'],
  ['note_doc_token', 'doc'],
  ['verbatim_doc_token', 'doc'],
  ['node_token', 'wiki'],
  ['space_id', 'space'],
  ['spreadsheet_token', 'spreadsheet'],
  ['base_token', 'base'],
  ['app_token', 'base'],
  ['table_id', 'table'],
  ['record_id', 'record'],
  ['sheet_id', 'sheet'],
  ['chat_id', 'chat'],
  ['message_id', 'message'],
  ['thread_id', 'thread'],
  ['open_id', 'user'],
  ['user_id', 'user'],
  ['meeting_id', 'meeting'],
  ['note_id', 'note'],
  ['minute_token', 'minute'],
  ['calendar_id', 'calendar'],
  ['event_id', 'event'],
  ['task_guid', 'task'],
  ['tasklist_guid', 'tasklist'],
]);

// 仅沿已知的元数据容器取定位符，避免把单元格自定义字段或富文本里的同名键当作资源标识。
const containers = new Set([
  'items',
  'results',
  'result_meta',
  'meta_data',
  'res_units',
  'files',
  'node',
  'nodes',
  'spaces',
  'document',
  'sheets',
  'tables',
  'user',
  'users',
  'sender',
  'chat_partner',
  'messages',
  'chats',
  'meetings',
  'minutes',
  'note',
  'task',
  'tasks',
  'tasklist',
  'tasklists',
  'calendar',
  'calendar_list',
  'event',
  'events',
]);

// 只提取飞书结构化定位字段。不把搜索词、标题、正文、成员姓名、分页游标或模型文字写入跨轮上下文。
function collectLocators(
  found: Map<string, Locator>,
  query: OfficeQuery,
  data: unknown,
  scoped: boolean,
) {
  // 按人的检索只允许沿同一来源继续读取详情，其他来源返回的同类定位符不能代替。
  const source = scoped ? memberSearchCommand(query) : '';
  function add(type: Locator['type'], id: unknown) {
    if (
      found.size >= 60 ||
      !identifier.safeParse(id).success ||
      typeof id !== 'string'
    )
      return;
    found.set(`${source}:${type}:${id}`, { type, id });
  }
  for (const [flag, value] of query.flags) {
    const key = flag
      .replaceAll('-', '_')
      .replace(/_ids$/, '_id')
      .replace('minute_tokens', 'minute_token');
    const type = keys.get(key);
    if (type) for (const id of value.split(',')) add(type, id);
  }
  function visit(obj: unknown, depth: number, field?: string) {
    if (!obj || typeof obj !== 'object' || depth > 6 || found.size >= 60)
      return;
    if (Array.isArray(obj)) {
      for (const item of obj) visit(item, depth + 1, field);
      return;
    }
    for (const [key, item] of Object.entries(obj)) {
      const type = keys.get(key);
      if (type) add(type, item);
      else if (
        key === 'id' &&
        field === 'items' &&
        query.operation.name === 'vc +search'
      )
        add('meeting', item);
      else if (
        key === 'token' &&
        field === 'items' &&
        query.operation.name === 'minutes +search'
      )
        add('minute', item);
      else if (key === 'obj_token' && 'obj_type' in obj) {
        if (obj.obj_type === 'docx') add('doc', item);
        if (obj.obj_type === 'sheet') add('spreadsheet', item);
        if (obj.obj_type === 'bitable') add('base', item);
      } else if (
        key === 'record_id_list' &&
        query.operation.name.startsWith('base +record-') &&
        Array.isArray(item)
      ) {
        for (const id of item) add('record', id);
      } else if (
        key === 'guid' &&
        query.operation.name.startsWith('task ') &&
        query.operation.name !== 'task comments list'
      )
        add(
          query.operation.name.includes('tasklist-search') ||
            query.operation.name === 'task tasklists list'
            ? 'tasklist'
            : 'task',
          item,
        );
      else if (key === 'url' && typeof item === 'string') {
        const u = URL.parse(item);
        if (u?.protocol === 'https:' && u.hostname.endsWith('.feishu.cn')) {
          const [, domain, id] = u.pathname.split('/');
          if (domain === 'docx') add('doc', id);
          else if (domain === 'wiki') add('wiki', id);
          else if (domain === 'sheets') add('spreadsheet', id);
          else if (domain === 'base') add('base', id);
        }
      } else if (containers.has(key)) visit(item, depth + 1, key);
    }
  }
  visit(data, 0);
}

// 同一查询只有成功拿到对应游标的下一页，才能消除之前的「还有更多」提示。
// 不根据模型文字判断是否读完，游标只存在于本轮内存中。
function pageKey(q: OfficeQuery) {
  const flag = q.operation.flags.find((f) =>
    ['page-token', 'cursor-id', 'offset'].includes(f),
  );
  const filters = q.args.filter((arg) => !arg.startsWith(`--${flag}=`)).sort();
  return {
    flag,
    current: flag && q.flags.get(flag),
    key: (cursor: string) => JSON.stringify([filters, cursor]),
  };
}

function trackPages(
  pending: Set<string>,
  q: OfficeQuery,
  result: Extract<OfficeCliResult, { status: 'ok' }>,
) {
  const data = z.record(z.string(), z.unknown()).safeParse(result.data);
  const page = data.success ? data.data : {};
  const { flag: cursorFlag, current, key } = pageKey(q);
  if (current) pending.delete(key(current));
  if (Array.isArray(page.truncations) && page.truncations.length)
    pending.add(key(''));
  if (page.has_more !== true && result.pagination?.complete !== false) return;
  const next =
    result.pagination?.next_token ??
    page.page_token ??
    page.next_page_token ??
    page.next_cursor_id ??
    page.next_offset ??
    (cursorFlag === 'offset' && q.flags.has('limit')
      ? Number(current ?? 0) + Number(q.flags.get('limit'))
      : undefined);
  pending.add(
    key(
      typeof next === 'string' || typeof next === 'number' ? String(next) : '',
    ),
  );
}

const aclScopes = [
  'docs:permission.member:retrieve',
  'docs:permission.member:readonly',
];
const unavailable =
  '本次未能取得可用资料。请检查「飞书授权状态」，或缩小时间、文档章节和表格范围后再查。';
function linksIn(text: string) {
  return (
    text.match(/https?:\/\/[^\s<>"'，。；、（）【】\]）)]+/giu) ?? []
  ).map((s) => s.replace(/[.,!?:]+$/u, ''));
}

// 每条追加消息的占位符都可能从 1 重新编号。合并原文前按本条事件重新分配，避免串人。
function appendMentions(
  text: string,
  mentions: readonly LarkMention[],
  combined: LarkMention[],
) {
  return text.replace(/@_user_\d+/g, (key) => {
    const mention = mentions.find((m) => m.key === key);
    if (!mention)
      throw new OfficeMemberClarification(
        '无法核实提及的成员，请重新 @ 对方。',
      );
    let n = combined.length + 1;
    while (combined.some((m) => m.key === `@_user_${n}`)) n++;
    const next = `@_user_${n}`;
    combined.push({ key: next, openId: mention.openId });
    return next;
  });
}

export async function searchOffice(
  db: PrismaClient,
  config: SearchConfig,
  services: OfficeServices,
  run: ClaimedOfficeRun,
  question: string,
  followup: boolean,
  signal: AbortSignal,
): Promise<SearchResult> {
  const owner = run.request;
  const { reader, oauth } = services;
  const end = owner.lease.deadlineAt.getTime();
  const until = (reserve: number) =>
    AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.max(0, end - reserve - Date.now())),
    ]);
  const reading = until(limits.summaryMs);
  const summary = until(limits.deliveryMs);
  const used = new Set(run.usedScopes);
  const ledgers = new Map<string, OfficeResource>();
  const found = new Map<string, Locator>();
  const missing = new Set<string>();
  const visited = new Set<string>();
  const material = new Set<string>();
  const pendingPages = new Set<string>();
  const documents = new Map<string, string>();
  const citations = new Map<string, ReturnType<typeof officeEvidence>>();
  let verifiedToken: string | undefined;
  let index = 0;
  let bytes = 0;
  let incomplete = false;
  let privateOnly = run.privateOnly || owner.chatType === 'p2p' || followup;
  let returned = 0;
  let nonEmpty = 0;
  let compacted: OfficeNotes | null = null;
  let evidence: unknown[] = [];
  let evidenceCount = 0;
  const fixed = (
    text: string,
    coverage: OfficeCoverage = 'CLARIFY',
  ): SearchResult => ({
    text,
    coverage,
    privateOnly: true,
    required: [...used],
  });
  async function guard() {
    signal.throwIfAborted();
    const scopes = await checkOfficeRead(db, owner);
    if ([...used].some((scope) => !scopes.includes(scope)))
      throw new OfficeAuthorizationUnavailable();
    signal.throwIfAborted();
    return scopes;
  }
  async function access(scopes: readonly string[], recheck = false) {
    signal.throwIfAborted();
    const token = await getLarkUserAccessToken(db, {
      ...owner,
      cipher: config.cipher,
      officeGrant: owner.grant,
      requiredScopes: scopes,
      refresh: oauth.refresh,
    });
    if (!token) throw new OfficeAuthorizationUnavailable();
    if (recheck || token !== verifiedToken) {
      await guard();
      const identity = await oauth.getIdentity(token, signal);
      if (
        identity.openId !== owner.expectedOpenId ||
        identity.tenantKey !== owner.tenantKey
      ) {
        await rejectNativeIdentity(db, owner, owner.grant);
        throw new OfficeIdentityChanged();
      }
      verifiedToken = token;
    }
    return token;
  }
  async function begin(name: string) {
    const operation = { name, index: ++index };
    const start = performance.now();
    const scopes = await checkOfficeRead(db, owner, operation);
    return {
      scopes,
      finish: (
        outcome: Parameters<typeof recordOfficeRead>[3],
        required: readonly string[] = [],
        direct = false,
      ) =>
        recordOfficeRead(
          db,
          owner,
          operation,
          outcome,
          performance.now() - start,
          required,
          direct,
        ),
    };
  }
  async function identity(name: string) {
    const op = await begin(name);
    const token = await access(['offline_access', ...used], true);
    await op.finish('ok');
    return token;
  }
  async function closeWith(text: string, coverage?: OfficeCoverage) {
    await takeOfficeSupplements(db, owner, 'stop');
    await identity('delivery_identity');
    return fixed(text, coverage);
  }
  await identity('identity');
  const prior = followup ? await officeHistory(db, owner, config.cipher) : null;
  if (prior === 'ambiguous')
    return closeWith(
      '有多个可能的话题，请引用要继续的那条回复，或说明具体资料。',
    );
  if (followup && !prior)
    return closeWith(
      '没有找到当前身份和会话下仍有效的资料引用。请指明要查的主题或重新发链接。',
    );
  if (!(await reader.verified(signal)))
    return closeWith('飞书检索组件暂不可用，请联系管理员核对安装版本。');
  const previous = prior
    ? references.parse(JSON.parse(prior.references))
    : null;
  const agent = createOfficeAgent(db, config, owner, async () => {
    await guard();
  });
  if (end - Date.now() <= limits.summaryMs)
    return closeWith('已到检索截止时间，没有取得可汇总的资料。', 'PARTIAL');
  let plan = normalizeOfficePlan(
    await agent.plan(question, run.receivedAt, reading),
    question,
  );
  if (plan.goal === 'clarify' || !plan.sources.length)
    return closeWith('请说明要查询的具体对象或时间范围，我会按你的要求检索。');
  function peopleFor(
    current: OfficePlan,
    text: string,
    mentions: readonly LarkMention[],
    inherited: z.infer<typeof memberReferences> | undefined,
    latest = text,
  ) {
    if (
      !mentionsAccountedFor(
        latest,
        mentions,
        current.memberFilters.flatMap((f) => f.targets),
      )
    )
      return '无法核实提及的成员，请重新 @ 对方。';
    return resolveOfficePeople(
      current,
      text,
      owner.expectedOpenId,
      mentions,
      async (targets) => {
        const op = await begin('team.member_lookup');
        const matches = await resolveTeamMembers(
          db,
          owner.workspaceId,
          targets,
        );
        await op.finish(
          matches.every((r) => r.status === 'matched') ? 'ok' : 'rejected',
          [],
          true,
        );
        return matches;
      },
      inherited,
    );
  }
  let mentions = run.mentions ?? [];
  const initialPeople = await peopleFor(
    plan,
    question,
    mentions,
    previous?.people,
  );
  if (typeof initialPeople === 'string') return closeWith(initialPeople);
  let people = initialPeople;
  const currentPeople = () =>
    people.map(({ role, value }) => ({
      role,
      openIds: value.split(','),
    }));
  if (people.length) privateOnly = true;
  let period = officeWindow(plan, question, run.receivedAt);
  let coverage = createOfficeCoverage(plan);
  const context = () => ({
    request: question,
    receivedAt: run.receivedAt,
    window: period,
    goal: plan.goal,
    currentGroup: owner.chatType === 'group' ? owner.chatId : null,
    previousReferences:
      !people.length ||
      JSON.stringify(previous?.people) === JSON.stringify(currentPeople())
        ? previous?.resources
        : null,
    memberFilters: plan.memberFilters,
    coverage: coverage.snapshot(),
    excluded: plan.exclude,
    previousEvidence: compacted,
    evidence,
  });
  async function compact() {
    if (!evidence.length) return;
    const notes = await agent.compact(context(), reading);
    const text = JSON.stringify(notes);
    if (
      !officeSafeText(text) ||
      notes.facts.some((fact) =>
        fact.sources.some((source) => !citations.has(source)),
      ) ||
      text.includes(verifiedToken ?? '') ||
      Buffer.byteLength(text) > 24 * 1024
    )
      throw new OfficeModelFailure('Office notes rejected');
    compacted = notes;
    pages.clear();
    evidence = [];
    bytes = 0;
  }
  async function readOne(q: OfficeQuery, batchSignal: AbortSignal) {
    const op = await begin(q.operation.name);
    const required = requiredOfficeScopes(q, op.scopes);
    if (!required) {
      for (const requirement of q.requires) {
        const choices =
          typeof requirement === 'string' ? [requirement] : requirement;
        if (choices.some((s) => op.scopes.includes(s))) continue;
        for (const [domain, group] of Object.entries(officeScopeGroups))
          if (group.some((s) => choices.includes(s))) missing.add(domain);
      }
      await op.finish('missing_scope', [], true);
      return { status: 'missing' as const };
    }
    if (batchSignal.aborted) {
      await op.finish('aborted', [], true);
      return { status: 'failed' as const };
    }
    const token = await access([...used, ...required]);
    await guard();
    if (batchSignal.aborted) {
      // 在等待鉴权时到达软截止，这条读取尚未发出，清结预留后才能使用同批已取得的材料。
      await op.finish('aborted', [], true);
      return { status: 'failed' as const };
    }
    let result: OfficeCliResult;
    try {
      result = await reader.execute(q, token, batchSignal);
    } catch (error) {
      const outcome =
        batchSignal.aborted && (!reading.aborted || signal.aborted)
          ? 'aborted'
          : batchSignal.aborted ||
              (error instanceof Error && error.name === 'TimeoutError')
            ? 'timeout'
            : error instanceof OfficeReadOversize
              ? 'oversize'
              : 'unknown';
      await op.finish(outcome, [], true);
      return { status: 'failed' as const };
    }
    if (result.status === 'unknown' && result.identityMismatch) {
      await op.finish('rejected', [], true);
      throw new OfficeIdentityChanged();
    }
    if (result.status !== 'ok' || result.data == null) {
      await op.finish(
        result.status === 'ok' ? 'unknown' : result.status,
        [],
        true,
      );
      return { status: 'failed' as const };
    }
    const raw = JSON.stringify(result);
    if (
      Buffer.byteLength(raw) > officeQueryBytes(q) ||
      raw.includes(token) ||
      !officeSafeText(raw)
    ) {
      await op.finish(
        Buffer.byteLength(raw) > officeQueryBytes(q) ? 'oversize' : 'rejected',
        [],
        true,
      );
      return { status: 'failed' as const };
    }
    const checked = inOfficeWindow(
      q,
      result.data,
      period,
      run.originalMessageId,
      plan.topic,
    );
    const data = checked.data;
    const resource = sharedOfficeResource(q, data);
    const empty = emptyOfficePage(data);
    await op.finish(
      checked.unverified ? 'rejected' : empty ? 'empty' : 'ok',
      required,
      !resource || checked.unverified,
    );
    return {
      status: checked.unverified
        ? ('partial' as const)
        : empty
          ? ('empty' as const)
          : ('read' as const),
      result: { ...result, data },
      required,
      resource,
    };
  }
  // 仅保留当前一批已经进入上下文的完整页面。缩小范围时可以重新过滤，不能重放相同请求。
  type ReadResult = Awaited<ReturnType<typeof readOne>>;
  const pages = new Map<OfficeQuery, ReadResult>();
  function remember(q: OfficeQuery, item: ReadResult) {
    if (!('result' in item) || !item.result) {
      privateOnly = true;
      incomplete = true;
      coverage.update(q, item.status);
      evidence.push({ operation: q.operation.name, status: item.status });
      return;
    }
    const { resource, result, required, status } = item;
    if (resource) ledgers.set(`${resource.type}:${resource.token}`, resource);
    else privateOnly = true;
    for (const scope of required) used.add(scope);
    const raw = JSON.stringify(result);
    const size = Buffer.byteLength(raw);
    if (bytes + size > limits.batchBytes) {
      incomplete = true;
      privateOnly = true;
      coverage.update(q, 'partial');
      return;
    }
    pages.set(q, item);
    bytes += size;
    if (status === 'partial') incomplete = true;
    coverage.update(q, status, result.data);
    trackPages(pendingPages, q, result);
    if (!emptyOfficePage(result.data))
      material.add(
        createHash('sha256')
          .update(q.operation.name)
          .update(JSON.stringify(result.data))
          .digest('hex'),
      );
    collectLocators(found, q, result.data, people.length > 0);
    const ref = `S${++evidenceCount}`;
    const source = officeEvidence(q, result.data, documents);
    if (!emptyOfficePage(result.data)) citations.set(ref, source);
    returned++;
    if (!emptyOfficePage(result.data)) nonEmpty++;
    evidence.push({
      ref,
      metadataOnly: source.metadata,
      operation: q.operation.name,
      filters: q.args.filter(
        (arg) => !people.some((f) => arg === `--${f.flag}=${f.value}`),
      ),
      result,
    });
  }
  let idle = 0;
  async function batch(queries: readonly OfficeQuery[]) {
    // 没有足够的定位条件构造首批请求时，Worker 没有尝试读取，不能算一次空转。
    if (!queries.length) return;
    const scheduled: OfficeQuery[] = [];
    const before = coverage.codes().join();
    const beforeCount = material.size;
    const beforePages = new Set(pendingPages);
    for (const original of queries) {
      const timed = boundOfficeQuery(original, period);
      const q = timed && applyOfficePeople(timed, people, found);
      if (
        q === null ||
        q.args.some((arg) => !officeSafeText(arg.replace(/^--[a-z_-]+=/u, '')))
      ) {
        evidence.push({
          operation: original.operation.name,
          status: 'outside_scope',
        });
        continue;
      }
      const key = JSON.stringify([...q.args].sort());
      const page = pageKey(q);
      const stalePage =
        page.current &&
        page.flag !== 'offset' &&
        !pendingPages.has(page.key(page.current));
      if (!coverage.allowed(q) || visited.has(key) || stalePage) {
        evidence.push({
          operation: q.operation.name,
          status: visited.has(key) ? 'already_attempted' : 'outside_scope',
        });
        continue;
      }
      visited.add(key);
      scheduled.push(q);
    }
    // 每组按各传输层的上限预留空间。固定接口可达 128 KiB，普通 CLI 最多 64 KiB。
    while (scheduled.length) {
      reading.throwIfAborted();
      const head = scheduled[0];
      if (!head) throw new Error('Missing office query');
      if (
        bytes + officeQueryBytes(head) > limits.batchBytes ||
        evidence.length > 16
      )
        await compact();
      let reserved = bytes;
      const group: OfficeQuery[] = [];
      const results = new Map<
        OfficeQuery,
        Awaited<ReturnType<typeof readOne>>
      >();
      const failure = new AbortController();
      let limit: OfficeBudgetExhausted | undefined;
      const batchSignal = AbortSignal.any([reading, failure.signal]);
      // 领取和预留之间不让出执行权。先完成的调用释放多余预留，空出的槽随即开始下一个来源。
      async function lane() {
        while (!batchSignal.aborted && !limit) {
          const q = scheduled[0];
          if (!q) return;
          const size = officeQueryBytes(q);
          if (reserved + size > limits.batchBytes) return;
          reserved += size;
          scheduled.shift();
          group.push(q);
          try {
            const result = await readOne(q, batchSignal);
            results.set(q, result);
            const bytes =
              'result' in result && result.result
                ? Buffer.byteLength(JSON.stringify(result.result))
                : 0;
            reserved += bytes - size;
          } catch (error) {
            if (error instanceof OfficeBudgetExhausted) limit = error;
            else if (!failure.signal.aborted) failure.abort(error);
            return;
          }
        }
      }
      await Promise.all(Array.from({ length: limits.readConcurrency }, lane));
      failure.signal.throwIfAborted();
      await guard();
      for (const q of group) {
        const item = results.get(q);
        if (!item && limit) continue;
        if (!item) throw new Error('Office batch interrupted');
        remember(q, item);
      }
      await reportOfficeCoverage(db, owner, coverage.codes());
      if (limit) throw limit;
    }
    const advanced =
      before !== coverage.codes().join() ||
      beforeCount !== material.size ||
      [...pendingPages].some((page) => !beforePages.has(page));
    idle = advanced ? 0 : idle + 1;
  }
  const supplements: string[] = [];
  let considering: string[] = [];
  async function incorporate(close: boolean) {
    const additions = await takeOfficeSupplements(db, owner, close);
    if (!additions.length) return false;
    // 取件后已进入 PROCESSING。人员解析中止时，本批也须明确结算为未纳入。
    considering = additions.map((a) => a.id);
    const combined = [...mentions];
    const latest = additions
      .map((a) => appendMentions(a.text, a.mentions ?? [], combined))
      .join('\n');
    const revised = [question, latest].join('\n');
    if (
      !officeSafeText(revised) ||
      Buffer.byteLength(revised) > 12000 ||
      reading.aborted
    ) {
      await finishOfficeSupplements(db, owner, considering, false);
      return true;
    }
    const next = normalizeOfficePlan(
      await agent.plan(revised, run.receivedAt, reading),
      revised,
      true,
    );
    if (
      next.goal === 'clarify' &&
      (people.length || next.memberFilters.length || /@_user_\d+/.test(latest))
    )
      throw new OfficeMemberClarification(
        '请明确新的查询对象和人员条件，本次未沿用之前的资料。',
      );
    const nextPeriod = officeWindow(next, revised, run.receivedAt, true);
    if (
      next.goal === 'clarify' ||
      next.sources.length === 0 ||
      next.sources.some(
        (d) => !plan.sources.includes(d) || plan.exclude.includes(d),
      ) ||
      (period &&
        (!nextPeriod ||
          Date.parse(nextPeriod.start) < Date.parse(period.start) ||
          Date.parse(nextPeriod.end) > Date.parse(period.end))) ||
      (plan.topic && plan.topic !== next.topic)
    ) {
      await finishOfficeSupplements(db, owner, considering, false);
      return true;
    }
    const resolved = await peopleFor(
      next,
      revised,
      combined,
      currentPeople(),
      latest,
    );
    if (typeof resolved === 'string')
      throw new OfficeMemberClarification(resolved);
    const changedPeople = JSON.stringify(people) !== JSON.stringify(resolved);
    people = resolved;
    mentions = combined;
    if (people.length) privateOnly = true;
    supplements.push(...considering);
    // 缩小查询范围后不能沿用旧摘要。开始新一轮读取，权限和任务总预算仍然共用。
    const reset =
      changedPeople ||
      JSON.stringify(plan.exclude) !== JSON.stringify(next.exclude) ||
      JSON.stringify(period) !== JSON.stringify(nextPeriod) ||
      next.sources.length !== plan.sources.length ||
      plan.topic !== next.topic;
    question = revised;
    plan = {
      ...next,
      exclude: [...new Set([...plan.exclude, ...next.exclude])],
    };
    if (!reset) return true;
    const samePeriod = JSON.stringify(period) === JSON.stringify(nextPeriod);
    const previousPages = changedPeople ? [] : [...pages];
    pages.clear();
    period = nextPeriod;
    evidenceCount = 0;
    material.clear();
    coverage = createOfficeCoverage(plan);
    evidence = [];
    compacted = null;
    returned = 0;
    nonEmpty = 0;
    bytes = 0;
    idle = 0;
    incomplete = false;
    found.clear();
    documents.clear();
    citations.clear();
    pendingPages.clear();
    missing.clear();
    const opening = openingOfficeQueries(plan, period, people);
    for (const [q, item] of previousPages) {
      if (!coverage.allowed(q) || !item.result) continue;
      if (samePeriod) {
        remember(q, item);
        continue;
      }
      // 日期收窄后，旧的详情和摘要不再作为证据。仅重筛仍属于入口的原始检索页。
      if (!opening.some((o) => o.args.join('\n') === q.args.join('\n')))
        continue;
      const filtered = inOfficeWindow(
        q,
        item.result.data,
        period,
        run.originalMessageId,
        plan.topic,
      );
      remember(q, {
        ...item,
        status:
          filtered.unverified || item.status === 'partial'
            ? 'partial'
            : emptyOfficePage(filtered.data)
              ? 'empty'
              : 'read',
        result: { ...item.result, data: filtered.data },
      });
    }
    if (started) {
      await reportOfficeCoverage(db, owner, coverage.codes());
      await batch(
        opening.filter((q) => !visited.has(JSON.stringify([...q.args].sort()))),
      );
    }
    return true;
  }
  let started = false;
  let closed = false;
  let stopReason: OfficeBudgetExhausted['limit'] | 'STEP_TIMEOUT' | undefined;
  try {
    await incorporate(false);
    await reportOfficeCoverage(db, owner, coverage.codes());
    started = true;
    await batch(openingOfficeQueries(plan, period, people));
    while (!reading.aborted && idle < 3) {
      if (await incorporate(false)) continue;
      if (bytes > 180 * 1024 || evidence.length >= 20) await compact();
      const action = await agent.next(context(), reading);
      if (action.type === 'done') {
        if (await incorporate(true)) continue;
        closed = true;
        break;
      }
      if (action.type === 'help') {
        evidence.push({ reference: action.content });
        // 工具说明不是新证据。连续查帮助也不能让没有进展的检索一直消耗模型用量。
        idle++;
        continue;
      }
      if (await incorporate(false)) continue;
      await batch(action.queries);
    }
  } catch (error) {
    if (error instanceof OfficeMemberClarification) {
      await finishOfficeSupplements(
        db,
        owner,
        [...supplements, ...considering],
        false,
      );
      return closeWith(error.message);
    }
    if (error instanceof OfficeBudgetExhausted) stopReason = error.limit;
    else if (
      error instanceof DOMException &&
      error.name === 'TimeoutError' &&
      !signal.aborted
    )
      stopReason = reading.aborted ? 'TIME' : 'STEP_TIMEOUT';
    else throw error;
  }
  if (!closed) {
    incomplete = true;
    await takeOfficeSupplements(
      db,
      owner,
      'stop',
      stopReason ?? (reading.aborted ? 'TIME' : 'STALLED'),
    );
  }
  await guard();
  const gap = missing.size
    ? [...missing].join('、') +
      '缺少授权。请私聊发送「补充飞书授权」，并核对应用是否已发布相应权限。'
    : '';
  const gaps = coverage.gaps();
  let partial = !!(
    incomplete ||
    pendingPages.size ||
    missing.size ||
    gaps.length
  );
  const note = partial
    ? '部分查询未取得完整结果，以上仅覆盖本次成功读取的资料。' +
      (pendingPages.size ? '存在未读完的分页。' : '') +
      (gaps.length ? `未覆盖或未核实的来源包括${gaps.join('、')}。` : '')
    : '';
  const empty = coverage.empty();
  const emptyText =
    empty.length && !pendingPages.size
      ? `本次范围内未找到匹配的${empty.join('、')}。`
      : '';
  const range = period
    ? '检索范围为 ' +
      period.start.replace('T', ' ').replace('+08:00', '') +
      ' 至 ' +
      period.end.replace('T', ' ').replace('+08:00', '') +
      '（上海时间，不含结束时刻）。'
    : '';
  if (!returned || !nonEmpty) {
    await finishOfficeSupplements(db, owner, supplements, false);
    const message = !returned
      ? gap ||
        (incomplete
          ? unavailable
          : '本次还没有读取资料，请补充要查询的对象或时间范围。')
      : partial
        ? '当前没有可核实的匹配资料，部分来源尚未查完。'
        : emptyText || '本次查询范围内没有找到匹配资料。';
    return closeWith(
      [
        ...new Set([
          message,
          range,
          gap,
          gaps.join('、'),
          pendingPages.size ? '仍有未读完的分页。' : '',
        ]),
      ]
        .filter(Boolean)
        .join('\n'),
      partial ? 'PARTIAL' : returned ? 'EMPTY' : 'CLARIFY',
    );
  }
  if (
    plan.goal === 'report' &&
    ![...citations.values()].some((source) => !source.metadata)
  ) {
    await finishOfficeSupplements(db, owner, supplements, false);
    return closeWith(
      [
        '本次仅取得资料线索，未能核实正文，无法据此确认项目进展或会议决议。',
        range,
        gap,
        emptyText,
        note,
      ]
        .filter(Boolean)
        .join('\n'),
      'PARTIAL',
    );
  }
  let limited = false;
  async function summarize(mode: 'final' | 'short') {
    try {
      return await agent.summarize(context(), summary, mode);
    } catch (error) {
      // 仅在数据库拒绝预留、尚未调用模型时重组上下文。保留完整页面，不能截短某一条正文。
      if (
        !(error instanceof OfficeBudgetExhausted) ||
        error.limit !== 'INPUT' ||
        error.remaining === undefined
      )
        throw error;
      const allowed = new Set(compacted?.facts.flatMap((fact) => fact.sources));
      const candidates = evidence;
      evidence = [];
      for (const item of candidates) {
        if (
          !item ||
          typeof item !== 'object' ||
          !('ref' in item) ||
          typeof item.ref !== 'string' ||
          !citations.has(item.ref)
        )
          continue;
        evidence.push(item);
        if (estimatedOfficeInput(JSON.stringify(context())) > error.remaining)
          evidence.pop();
        else allowed.add(item.ref);
      }
      if (!allowed.size) throw error;
      for (const ref of citations.keys())
        if (!allowed.has(ref)) citations.delete(ref);
      limited = true;
      partial = true;
      return agent.summarize(context(), summary, mode);
    }
  }
  function render(answer: string) {
    const cited = new Set(
      [...answer.matchAll(/\[S\d+\]/g)].map(([raw]) => raw.slice(1, -1)),
    );
    const sources: string[] = [];
    const links = new Set<string>();
    let body = false;
    for (const id of cited) {
      const source = citations.get(id);
      if (!source) return null;
      if (!source.metadata) body = true;
      sources.push(`[${id}] ${source.label}`);
      for (const url of source.urls) links.add(url);
    }
    if (
      (plan.goal === 'report' && !body) ||
      !linksIn(answer).every((url) => links.has(url))
    )
      return null;
    const text = [
      answer,
      range,
      gap,
      emptyText,
      note,
      limited ? '受剩余用量限制，部分资料未纳入本次汇总。' : '',
      sources.length ? `依据\n${sources.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return text.length <= 3300 &&
      officeSafeText(text) &&
      !/<at\b|<img\b|<script\b/i.test(text)
      ? text
      : null;
  }
  let text = render(await summarize('final'));
  if (!text) text = render(await summarize('short'));
  if (!text) throw new OfficeModelFailure('Unsafe office response');
  await finishOfficeSupplements(db, owner, supplements, true);
  const scopes = await guard();
  if (!privateOnly && ledgers.size) {
    const permission = aclScopes.find((s) => scopes.includes(s));
    if (!permission) privateOnly = true;
    else
      for (const resource of ledgers.values()) {
        const op = await begin('drive.permission.members.list');
        const token = await access([...used, permission]);
        let visible = false;
        try {
          visible = await reader.groupHasAccess(
            resource,
            owner.chatId,
            token,
            signal,
          );
        } catch {
          visible = false;
        }
        await op.finish(
          visible ? 'ok' : 'denied',
          visible ? [permission] : [],
          !visible,
        );
        if (!visible) {
          privateOnly = true;
          break;
        }
        used.add(permission);
      }
  } else privateOnly = true;
  const deliveryToken = await identity('delivery_identity');
  if (text.includes(deliveryToken))
    throw new OfficeModelFailure('Office answer rejected');
  return {
    text,
    privateOnly,
    coverage: partial ? 'PARTIAL' : 'COMPLETE',
    required: [...used],
    ...((found.size || people.length) && {
      references: JSON.stringify(
        people.length
          ? {
              resources: [...found.values()],
              people: currentPeople(),
            }
          : [...found.values()],
      ),
      topic: prior?.topic,
    }),
  };
}
