import type {
  LarkMention,
  TeamMemberLookup,
  TeamMemberResult,
} from '@deepauto/db';
import { type OfficeQuery, parseOfficeQuery } from '@deepauto/lark';
import { z } from 'zod';

export const officeDomains = [
  'docs',
  'group',
  'direct',
  'chat',
  'meetings',
  'minutes',
  'tasks',
  'calendar',
  'sheets',
  'base',
  'people',
] as const;
export type OfficeDomain = (typeof officeDomains)[number];
const domain = z.enum(officeDomains);
export const memberTarget = z.strictObject({
  type: z.enum(['self', 'name', 'githubLogin', 'mention']),
  value: z.string().trim().min(1).max(128),
});
type MemberTarget = z.infer<typeof memberTarget>;

// 只检查本条消息新出现的提及，追问允许明确替换先前的成员。
export function mentionsAccountedFor(
  text: string,
  mentions: readonly LarkMention[],
  targets: readonly MemberTarget[],
) {
  return Array.from(text.matchAll(/@_user_\d+/g), ([key]) => key).every(
    (key) =>
      mentions.some((m) => m.key === key) &&
      targets.some((t) => t.type === 'mention' && t.value === key),
  );
}

// 只有本条消息中的原文可以指名，身份值来自已核验的发送者和飞书提及关系。
export function memberLookups(
  targets: readonly MemberTarget[],
  text: string,
  senderOpenId: string,
  mentions: readonly LarkMention[],
): TeamMemberLookup[] | null {
  const result: TeamMemberLookup[] = [];
  for (const { type, value } of targets) {
    if (!text.includes(value)) return null;
    if (type === 'self') {
      if (!/^(我|本人|自己|me|my|myself|i)$/iu.test(value)) return null;
      if (value === '我' && !/(?<!帮|替|给|为)我(?!们)/u.test(text))
        return null;
      result.push({ type: 'openId', value: senderOpenId });
    } else if (type === 'mention') {
      const matching = mentions.filter((item) => item.key === value);
      const [mention] = matching;
      if (!mention || matching.length !== 1) return null;
      result.push({ type: 'openId', value: mention.openId });
    } else {
      if (/@_user_|\p{Cc}/u.test(value)) return null;
      if (
        type === 'githubLogin' &&
        !text.split(/[^a-z0-9_-]+/iu).includes(value)
      )
        return null;
      result.push({ type, value });
    }
  }
  return result;
}

export function memberIssue(results: readonly TeamMemberResult[]) {
  if (results.some((r) => r.status === 'ambiguous'))
    return '有多位同名成员，请直接 @ 对方或提供完整的 GitHub 登录名。';
  if (results.some((r) => r.status === 'not_found'))
    return '当前工作区未找到匹配的有效成员，请核对完整姓名或直接 @ 对方。';
  return null;
}

const memberRoles = {
  sender: ['im +messages-search', 'sender'],
  document_owner: ['drive +search', 'creator-ids'],
  document_creator: ['drive +search', 'original-creator-ids'],
  meeting_participant: ['vc +search', 'participant-ids'],
  meeting_organizer: ['vc +search', 'organizer-ids'],
  minute_participant: ['minutes +search', 'participant-ids'],
  minute_owner: ['minutes +search', 'owner-ids'],
  task_assignee: ['task +search', 'assignee'],
  task_creator: ['task +search', 'creator'],
  attendee: ['calendar +search-event', 'attendee-ids'],
} as const;

const memberRole = z.enum([
  'sender',
  'document_owner',
  'document_creator',
  'meeting_participant',
  'meeting_organizer',
  'minute_participant',
  'minute_owner',
  'task_assignee',
  'task_creator',
  'attendee',
]);
const memberFilter = z.strictObject({
  role: memberRole,
  targets: z.array(memberTarget).min(1).max(10),
});
const openId = z
  .string()
  .regex(/^ou_[A-Za-z0-9_-]+$/)
  .max(191);
// 追问只保存角色和已解析的定位符，不保存人名，也不允许模型直接提供 open ID。
export const memberReferences = z
  .array(
    z.strictObject({
      role: memberRole,
      openIds: z.array(openId).min(1).max(10),
    }),
  )
  .max(10);

export const planSchema = z.strictObject({
  sources: z.array(domain).max(officeDomains.length),
  exclude: z.array(domain).max(officeDomains.length),
  memberFilters: z.array(memberFilter).max(10),
  topic: z.string().max(180),
  period: z.enum(['last_week_rolling', 'explicit', 'unspecified']),
  start: z.string().max(40),
  end: z.string().max(40),
  goal: z.enum(['find', 'summarize', 'report', 'clarify']),
  meetingNotes: z.boolean(),
});
export type OfficePlan = z.infer<typeof planSchema>;
export type OfficeWindow = { start: string; end: string };

type PersonFilter = {
  role: z.infer<typeof memberRole>;
  command: string;
  flag: string;
  value: string;
};
const searchCommands: Partial<Record<OfficeDomain, string>> = {
  docs: 'drive +search',
  group: 'im +messages-search',
  direct: 'im +messages-search',
  chat: 'im +messages-search',
  meetings: 'vc +search',
  minutes: 'minutes +search',
  tasks: 'task +search',
  calendar: 'calendar +search-event',
};

export function memberSearchCommand(q: OfficeQuery) {
  return searchCommands[officeDomain(q)];
}

export async function resolveOfficePeople(
  plan: OfficePlan,
  question: string,
  senderOpenId: string,
  mentions: readonly LarkMention[],
  lookup: (targets: TeamMemberLookup[]) => Promise<TeamMemberResult[]>,
  previous: z.infer<typeof memberReferences> = [],
): Promise<PersonFilter[] | string> {
  const filters: PersonFilter[] = [];
  const clarify =
    '请明确需要查询的成员及其身份，例如谁发送的消息、谁负责的任务。';
  const requested = plan.memberFilters.map(({ role, targets }) => ({
    role,
    lookups: memberLookups(targets, question, senderOpenId, mentions),
  }));
  for (const { role, openIds } of previous) {
    if (!requested.some((item) => item.role === role)) {
      requested.push({
        role,
        lookups: openIds.map(
          (value): TeamMemberLookup => ({ type: 'openId', value }),
        ),
      });
    }
  }
  for (const { role, lookups } of requested) {
    const [command, flag] = memberRoles[role];
    if (
      !lookups ||
      !plan.sources.some((d) => searchCommands[d] === command) ||
      filters.some((f) => f.command === command && f.flag === flag)
    )
      return clarify;
    const results = await lookup(lookups);
    const issue = memberIssue(results);
    if (issue) return issue;
    const ids: string[] = [];
    for (const result of results) {
      if (result.status !== 'matched') return clarify;
      const parsed = openId.safeParse(result.member.openId);
      if (!parsed.success) return '无法核实成员的飞书身份，请检查工作区绑定。';
      ids.push(parsed.data);
    }
    if (!ids.length) return clarify;
    filters.push({ role, command, flag, value: ids.sort().join(',') });
  }
  // 纪要会同时检索会议与妙记，两侧都必须限定人员，不能让另一侧退化成全量查询。
  if (
    plan.meetingNotes &&
    plan.sources.includes('minutes') &&
    plan.sources.includes('meetings') &&
    filters.some((f) => f.command === searchCommands.meetings) !==
      filters.some((f) => f.command === searchCommands.minutes)
  )
    return clarify;
  return filters.sort((a, b) => a.role.localeCompare(b.role));
}

// 按人检索后，详情只能沿本轮已返回的定位符读取，不能改用列表命令绕开人员条件。
const detailTargets = new Map<string, [string, string]>([
  ['im +messages-mget', ['message-ids', 'message']],
  ['docs +fetch', ['doc', 'doc']],
  ['wiki +node-get', ['node-token', 'wiki']],
  ['vc +detail', ['meeting-ids', 'meeting']],
  ['vc +meeting-events', ['meeting-id', 'meeting']],
  ['vc +recording', ['meeting-ids', 'meeting']],
  ['note +detail', ['note-id', 'note']],
  ['note +transcript', ['note-id', 'note']],
  ['minutes +detail', ['minute-tokens', 'minute']],
  ['task tasks get', ['task-guid', 'task']],
  ['task subtasks list', ['task-guid', 'task']],
  ['task comments list', ['resource-id', 'task']],
  ['calendar +meeting', ['event-ids', 'event']],
  ['calendar +list-attendees', ['event-id', 'event']],
  ['calendar events get', ['event-id', 'event']],
]);

export function applyOfficePeople(
  q: OfficeQuery,
  filters: readonly PersonFilter[],
  found: ReadonlyMap<string, unknown>,
) {
  const command = memberSearchCommand(q);
  const required = filters.filter((f) => f.command === command);
  if (!required.length) return q;
  if (q.operation.name !== command) {
    const target = detailTargets.get(q.operation.name);
    if (!target) return null;
    const ids = q.flags.get(target[0]);
    return ids &&
      ids.split(',').every((id) => found.has(`${command}:${target[1]}:${id}`))
      ? q
      : null;
  }
  const flags = new Map(q.flags);
  for (const [key, value] of flags) {
    if (
      [
        'mine',
        'created-by-me',
        'sharer-ids',
        'at-chatter-ids',
        'follower',
        'is-at-me',
      ].includes(key)
    )
      return null;
    if (
      Object.values(memberRoles).some(
        ([op, flag]) => command === op && key === flag,
      ) &&
      !required.some((f) => f.flag === key && f.value === value)
    )
      return null;
  }
  if (required.every(({ flag, value }) => flags.get(flag) === value)) return q;
  for (const { flag, value } of required) flags.set(flag, value);
  // 通过统一解析器重建命令，避免重复传入内部的分页上限和默认选项。
  return parseOfficeQuery([
    ...q.operation.name.split(' '),
    ...Array.from(flags, ([k, v]) => `--${k}=${v}`),
  ]);
}
const labels: Record<OfficeDomain, string> = {
  docs: '文档',
  group: '群聊',
  direct: '一对一聊天',
  chat: '聊天',
  meetings: '会议',
  minutes: '妙记',
  tasks: '任务',
  calendar: '日历',
  sheets: '电子表格',
  base: '多维表格',
  people: '人员',
};
type Coverage =
  | 'pending'
  | 'read'
  | 'empty'
  | 'missing'
  | 'failed'
  | 'partial'
  | 'metadata';
const coverageLabels: Record<Coverage, string> = {
  pending: '未查完',
  read: '已读取',
  empty: '未找到匹配资料',
  missing: '缺少授权',
  failed: '未能读取',
  partial: '仅取得部分资料',
  metadata: '仅取得线索，未核实正文',
};

function localIso(ms: number) {
  return new Date(ms + 8 * 3600_000).toISOString().replace('Z', '+08:00');
}

export function officeCoverageText(codes: string[]) {
  return codes
    .flatMap((code) => {
      const source = officeDomains.find((d) => code.startsWith(`${d}_`));
      if (!source) return [];
      const state = code.slice(source.length + 1);
      const caption =
        state === 'pending'
          ? '待检索'
          : Object.entries(coverageLabels).find(([k]) => k === state)?.[1];
      return caption ? [labels[source] + caption] : [];
    })
    .join(' · ');
}

export function officeWindow(
  plan: OfficePlan,
  question: string,
  receivedAt: Date,
  supplement = false,
): OfficeWindow | null {
  const end = receivedAt.getTime();
  if (
    plan.period === 'last_week_rolling' ||
    (!supplement && /(?:最近|过去|近)(?:一周|七天|7天|1周)/u.test(question))
  )
    return { start: localIso(end - 7 * 86400_000), end: localIso(end) };
  if (plan.period !== 'explicit') return null;
  const dates = [plan.start, plan.end].map((d) =>
    z.iso.datetime({ offset: true }).safeParse(d),
  );
  if (
    !dates.every((d) => d.success) ||
    Date.parse(plan.start) >= Date.parse(plan.end)
  )
    throw new Error('Invalid office period');
  return {
    start: localIso(Date.parse(plan.start)),
    end: localIso(Date.parse(plan.end)),
  };
}

// 二次检索和翻页不能丢掉原时间条件。只允许在原窗口内收紧时间，不能扩大后再依赖模型筛选。
export function boundOfficeQuery(q: OfficeQuery, period: OfficeWindow | null) {
  if (
    !period ||
    !q.operation.flags.includes('start') ||
    !q.operation.flags.includes('end')
  )
    return q;
  const start = q.flags.get('start');
  const end = q.flags.get('end');
  const left = start
    ? Math.max(timeValue(start), Date.parse(period.start))
    : Date.parse(period.start);
  const right = end
    ? Math.min(timeValue(end), Date.parse(period.end))
    : Date.parse(period.end);
  if (!Number.isFinite(left) || !Number.isFinite(right) || left >= right)
    return null;
  // 从解析后的命令重建用户参数，默认分页、安全选项由同一解析器补齐。
  return parseOfficeQuery([
    ...q.operation.name.split(' '),
    ...q.args.filter(
      (v) => v.startsWith('--') && !/^--(?:start=|end=|no-reactions$)/.test(v),
    ),
    `--start=${localIso(left)}`,
    `--end=${localIso(right)}`,
  ]);
}

export function officeDomain(q: OfficeQuery): OfficeDomain {
  const op = q.operation.name;
  switch (op.split(' ')[0]) {
    case 'im':
      return q.flags.get('chat-type') === 'group'
        ? 'group'
        : q.flags.get('chat-type') === 'p2p' || q.flags.has('user-id')
          ? 'direct'
          : 'chat';
    case 'vc':
    case 'note':
      return 'meetings';
    case 'minutes':
      return 'minutes';
    case 'task':
      return 'tasks';
    case 'calendar':
      return 'calendar';
    case 'sheets':
      return 'sheets';
    case 'base':
      return 'base';
    case 'contact':
      return 'people';
    default:
      return 'docs';
  }
}

export function normalizeOfficePlan(
  plan: OfficePlan,
  question: string,
  supplement = false,
) {
  const excluded = new Set(plan.exclude);
  const named = new Set(plan.sources);
  // 原题明确限定群聊时，不允许无类型的搜索快捷命令附带一对一历史。
  if (
    /群聊|群消息|群里|项目群/u.test(question) &&
    !/私聊|一对一|单聊/u.test(question)
  ) {
    excluded.add('direct');
    named.delete('chat');
    if (
      !excluded.has('group') &&
      (!supplement || plan.sources.includes('chat'))
    )
      named.add('group');
  }
  if (plan.meetingNotes) {
    named.add('meetings');
    named.add('minutes');
  }
  for (const source of excluded) named.delete(source);
  if (excluded.has('chat')) {
    named.delete('group');
    named.delete('direct');
  }
  return {
    ...plan,
    topic:
      question.includes(plan.topic) &&
      !plan.memberFilters.some((f) =>
        f.targets.some((t) => t.value === plan.topic),
      )
        ? plan.topic
        : '',
    sources: [...named],
    exclude: [...excluded],
  };
}

// 人员查询和分页在执行前统一绑定已解析的身份，不能退化为无条件搜索。
export function openingOfficeQueries(
  plan: OfficePlan,
  period: OfficeWindow | null,
  people: readonly PersonFilter[],
) {
  if (plan.goal === 'clarify') return [];
  const args = plan.topic ? [`--query=${plan.topic}`] : [];
  const timed = period
    ? [...args, `--start=${period.start}`, `--end=${period.end}`]
    : args;
  const queries: OfficeQuery[] = [];
  for (const source of officeDomains) {
    const command = searchCommands[source];
    if (!command || !plan.sources.includes(source)) continue;
    const filters = people.filter((f) => f.command === command);
    if (
      !plan.topic &&
      !filters.length &&
      (!period ||
        !['meetings', 'minutes', 'group', 'direct', 'chat'].includes(source))
    )
      continue;
    const options = source === 'docs' || source === 'tasks' ? args : timed;
    const input = [...command.split(' '), ...options];
    if (source === 'docs') input.push('--sort=edit_time');
    if (source === 'group') input.push('--chat-type=group');
    if (source === 'direct') input.push('--chat-type=p2p');
    for (const { flag, value } of filters) input.push(`--${flag}=${value}`);
    const parsed = parseOfficeQuery(input);
    if (parsed) queries.push(parsed);
  }
  return queries;
}

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}
function timeValue(value: unknown) {
  if (
    typeof value === 'number' ||
    (typeof value === 'string' && /^\d{10,13}$/.test(value))
  ) {
    const n = Number(value);
    return n < 1e11 ? n * 1000 : n;
  }
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d[T ]/.test(value))
    return NaN;
  const stamp = value.replace(' ', 'T');
  return Date.parse(
    /(Z|[+-]\d\d:\d\d)$/.test(stamp) ? stamp : `${stamp}+08:00`,
  );
}

export function inOfficeWindow(
  q: OfficeQuery,
  data: unknown,
  window: OfficeWindow | null,
  original: string,
  topic: string,
) {
  if (!record(data)) return { data, unverified: false };
  const name = q.operation.name;
  const clock =
    name === 'drive +search' || name === 'docs +search'
      ? ['edit_time', 'update_time', 'latest_modify_time', 'modified_time']
      : name.startsWith('im +messages') || name.includes('messages-list')
        ? ['create_time']
        : name === 'vc +search'
          ? ['start_time', 'meeting_start_time']
          : name === 'minutes +search'
            ? ['start_time', 'create_time', 'create_time_ms']
            : null;
  if (!clock) return { data, unverified: false };
  const filtered = { ...data };
  let unverified = false;
  for (const key of [
    'items',
    'files',
    'res_units',
    'messages',
    'meetings',
    'minutes',
    'results',
  ]) {
    const rows = data[key];
    if (!Array.isArray(rows)) continue;
    filtered[key] = rows.filter((item) => {
      if (!record(item)) {
        if (window) unverified = true;
        return !window;
      }
      if (name.startsWith('im ')) {
        if (
          item.message_id === original ||
          item.deleted === true ||
          item.sender_type === 'bot' ||
          item.sender_type === 'app' ||
          (record(item.sender) &&
            ['app', 'bot'].includes(
              String(item.sender.sender_type ?? item.sender.type),
            ))
        )
          return false;
        if (
          q.flags.get('chat-type') === 'group' &&
          (item.chat_type === 'p2p' || item.chat_partner)
        )
          return false;
        if (q.flags.get('chat-type') === 'p2p' && item.chat_type === 'group')
          return false;
      }
      if (topic && name.endsWith('search') && q.flags.get('query') === topic) {
        const fields = [
          item.title,
          item.subject,
          item.topic,
          item.content,
          item.summary,
          item.summary_highlighted,
          item.title_highlighted,
          record(item.display_info) ? item.display_info.topic : undefined,
        ].filter((v): v is string => typeof v === 'string');
        if (
          fields.length &&
          !fields.some((v) =>
            v
              .replace(/<\/?hb?>/gi, '')
              .toLowerCase()
              .includes(topic.toLowerCase()),
          )
        )
          return false;
      }
      if (!window) return true;
      const when = clock
        .flatMap((k) => [
          timeValue(item[k]),
          timeValue(item[`${k}_iso`]),
          record(item.meta_data) ? timeValue(item.meta_data[k]) : NaN,
        ])
        .find((t) => Number.isFinite(t));
      if (when === undefined) {
        unverified = true;
        return false;
      }
      return when >= Date.parse(window.start) && when < Date.parse(window.end);
    });
  }
  return { data: filtered, unverified };
}

export function emptyOfficePage(data: unknown) {
  if (!record(data)) return false;
  const lists = [
    'items',
    'files',
    'res_units',
    'messages',
    'meetings',
    'minutes',
    'results',
    'tasks',
    'events',
    'users',
  ]
    .map((k) => data[k])
    .filter(Array.isArray);
  return lists.length > 0 && lists.every((x) => !x.length);
}

function hasNotes(data: unknown, depth = 0): boolean {
  if (depth > 5) return false;
  if (Array.isArray(data)) return data.some((v) => hasNotes(v, depth + 1));
  if (!record(data)) return false;
  return (
    ['summary', 'transcript', 'plain_text', 'todos', 'chapters'].some((k) => {
      const v = data[k];
      return typeof v === 'string'
        ? !!v.trim()
        : Array.isArray(v) && !!v.length;
    }) ||
    ['note', 'artifacts', 'minutes', 'items', 'transcript', 'summary'].some(
      (k) => hasNotes(data[k], depth + 1),
    )
  );
}

// 来源目录只在本次执行的内存中使用。仅采纳结构化结果中的飞书原链接，不能把正文里的
// 任意网址、搜索片段或模型拼出的链接当作引用；多个命中不臆选其中一个作为整页出处。
export function officeEvidence(
  q: OfficeQuery,
  data: unknown,
  documents: Map<string, string>,
) {
  const name = q.operation.name;
  const source = officeDomain(q);
  const rows = record(data)
    ? [
        data.items,
        data.files,
        data.res_units,
        data.messages,
        data.meetings,
        data.minutes,
        data.results,
        data.tasks,
        data.events,
      ]
        .filter(Array.isArray)
        .flat()
        .filter(record)
    : [];
  const urls = new Set<string>();
  const dates = new Set<string>();
  for (const item of rows.length ? rows : record(data) ? [data] : []) {
    const meta = record(item.meta_data) ? item.meta_data : item;
    for (const value of [
      item.url,
      meta.url,
      item.doc_url,
      item.meeting_url,
      item.minute_url,
    ]) {
      if (
        typeof value !== 'string' ||
        value.length > 512 ||
        /[\s<>"'\\]/u.test(value)
      )
        continue;
      const u = URL.parse(value);
      if (
        !u ||
        u.protocol !== 'https:' ||
        !u.hostname.endsWith('.feishu.cn') ||
        u.username ||
        u.password ||
        u.port
      )
        continue;
      urls.add(value);
      const id = /^\/docx\/([a-z0-9_-]+)\/?$/i.exec(u.pathname)?.[1];
      if (id && (name === 'drive +search' || name === 'docs +search'))
        documents.set(id, value);
    }
    const stamp = [
      meta.edit_time,
      meta.update_time,
      meta.latest_modify_time,
      meta.modified_time,
      item.start_time,
      item.meeting_start_time,
      item.create_time,
      item.create_time_ms,
    ]
      .map(timeValue)
      .find(Number.isFinite);
    if (stamp !== undefined && Math.abs(stamp) <= 8.64e15 - 86400000)
      dates.add(localIso(stamp).slice(0, 10));
  }
  const docId = q.flags.get('doc');
  const docUrl = docId && documents.get(docId);
  if (docUrl) urls.add(docUrl);
  const metadata =
    (source === 'docs' && name !== 'docs +fetch') ||
    ((source === 'meetings' || source === 'minutes') &&
      (name.endsWith('+search') || !hasNotes(data)));
  return {
    label: [
      labels[source] + (metadata ? '线索' : ''),
      dates.size === 1 ? [...dates][0] : '',
      urls.size === 1 ? [...urls][0] : '',
    ]
      .filter(Boolean)
      .join(' '),
    metadata,
    urls,
  };
}

export function createOfficeCoverage(plan: OfficePlan) {
  const states = new Map<OfficeDomain, Coverage>(
    plan.sources.map((source) => [source, 'pending']),
  );
  const denied = new Set(plan.exclude);
  const groupOnly =
    denied.has('direct') ||
    (plan.sources.includes('group') &&
      !plan.sources.includes('direct') &&
      !plan.sources.includes('chat'));
  const directOnly =
    denied.has('group') ||
    (plan.sources.includes('direct') &&
      !plan.sources.includes('group') &&
      !plan.sources.includes('chat'));
  const noteDocs = new Set<string>();
  const groupIds = new Set<string>();
  const messageIds = new Set<string>();
  const threadIds = new Set<string>();
  const notesRead = new Set<OfficeDomain>();
  let documentBody = false;
  const allowed = (q: OfficeQuery) => {
    const d = officeDomain(q);
    if (
      denied.has(d) ||
      ((d === 'direct' || d === 'group') && denied.has('chat'))
    )
      return false;
    const noteDoc =
      q.operation.name === 'docs +fetch' &&
      noteDocs.has(q.flags.get('doc') ?? '');
    const chatSource = d === 'chat' || d === 'group' || d === 'direct';
    if (
      !states.has(d) &&
      !noteDoc &&
      !(
        chatSource &&
        ['chat', 'group', 'direct'].some((x) =>
          plan.sources.some((s) => s === x),
        )
      )
    )
      return false;
    if ((d === 'direct' && groupOnly) || (d === 'group' && directOnly))
      return false;
    if (d === 'chat' && (groupOnly || directOnly)) {
      if (q.operation.name === 'im +messages-search') return false;
      if (q.operation.name === 'im +chat-messages-list')
        return groupOnly && groupIds.has(q.flags.get('chat-id') ?? '');
      if (q.operation.name === 'im +messages-mget')
        return (q.flags.get('message-ids') ?? '')
          .split(',')
          .every((id) => messageIds.has(id));
      if (q.operation.name === 'im +threads-messages-list')
        return threadIds.has(q.flags.get('thread') ?? '');
      return (
        groupOnly &&
        ['im +chat-members-list', 'im +chat-search'].includes(q.operation.name)
      );
    }
    return true;
  };
  function update(q: OfficeQuery, status: Coverage, data?: unknown) {
    let source = officeDomain(q);
    if (source === 'chat' && groupOnly) source = 'group';
    if (source === 'chat' && directOnly) source = 'direct';
    if (
      (source === 'direct' || source === 'group') &&
      states.has('chat') &&
      !states.has(source)
    )
      source = 'chat';
    if (
      status === 'read' &&
      q.operation.name === 'docs +fetch' &&
      !noteDocs.has(q.flags.get('doc') ?? '')
    )
      documentBody = true;
    if (status === 'read' && plan.meetingNotes) {
      if (q.operation.name === 'note +detail' && record(data)) {
        for (const item of [
          data,
          data.note,
          ...(Array.isArray(data.items) ? data.items : []),
        ]) {
          if (record(item))
            for (const key of ['note_doc_token', 'verbatim_doc_token'])
              if (typeof item[key] === 'string') noteDocs.add(item[key]);
        }
      }
      if (
        (source === 'meetings' || source === 'minutes') &&
        !q.operation.name.endsWith('+search') &&
        hasNotes(data)
      )
        notesRead.add(source);
      if (
        q.operation.name === 'docs +fetch' &&
        noteDocs.has(q.flags.get('doc') ?? '')
      ) {
        notesRead.add('meetings');
        source = 'meetings';
      }
    }
    if (
      status === 'read' &&
      q.operation.name === 'im +messages-search' &&
      record(data)
    ) {
      for (const rows of [data.messages, data.items])
        if (Array.isArray(rows))
          for (const row of rows)
            if (record(row)) {
              if (typeof row.chat_id === 'string' && source === 'group')
                groupIds.add(row.chat_id);
              if (typeof row.message_id === 'string')
                messageIds.add(row.message_id);
              if (typeof row.thread_id === 'string')
                threadIds.add(row.thread_id);
            }
    }
    if (!states.has(source)) return;
    const old = states.get(source);
    if (old === 'partial') return;
    if (
      (old === 'read' && (status === 'missing' || status === 'failed')) ||
      (status === 'read' && (old === 'missing' || old === 'failed'))
    )
      status = 'partial';
    if (status === 'empty' && old !== 'pending' && old !== 'empty') return;
    states.set(source, status);
  }
  function snapshot() {
    return Array.from(states, ([source, status]) => {
      if (
        plan.meetingNotes &&
        !notesRead.has(source) &&
        (source === 'meetings' || source === 'minutes') &&
        status === 'read'
      )
        status = 'metadata';
      if (
        plan.goal === 'report' &&
        source === 'docs' &&
        !documentBody &&
        status === 'read'
      )
        status = 'metadata';
      return { source, status };
    });
  }
  return {
    allowed,
    update,
    snapshot,
    codes: () => snapshot().map((s) => `${s.source}_${s.status}`),
    gaps: () =>
      snapshot()
        .filter((s) => s.status !== 'read' && s.status !== 'empty')
        .map((s) => `${labels[s.source]}（${coverageLabels[s.status]}）`),
    empty: () =>
      snapshot()
        .filter((s) => s.status === 'empty')
        .map((s) => labels[s.source]),
  };
}
