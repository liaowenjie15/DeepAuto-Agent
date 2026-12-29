import type { OfficeReadScope } from '@deepauto/contracts';
import { z } from 'zod';

type Requirement = OfficeReadScope | readonly OfficeReadScope[];
type ReadOperation = {
  name: string;
  requires: readonly Requirement[];
  flags: string[];
  required: string[];
};

const paging = 'page-size page-token';
const period = 'start end';
const search = `query ${period} ${paging}`;
const baseTable = 'base-token table-id';
const records = 'field-id view-id filter-json sort-json offset limit';
const sheet = 'spreadsheet-token';
const calendarRead = [
  'calendar:calendar.event:read',
  'calendar:calendar:readonly',
] as const;
const groupMessages = [
  'im:message:readonly',
  'im:message.group_msg:get_as_user',
] as const;
const directMessages = [
  'im:message:readonly',
  'im:message.p2p_msg:get_as_user',
] as const;
const chats = ['im:chat:read', 'im:chat:readonly'] as const;
const spreadsheet = [
  'sheets:spreadsheet:read',
  'sheets:spreadsheet:readonly',
] as const;
const baseRecords = ['base:record:read', 'bitable:app:readonly'] as const;
const wikiNode = ['wiki:node:retrieve', 'wiki:wiki:readonly'] as const;
const meeting = 'vc:meeting.meetingevent:read';
const minute = [
  'minutes:minutes.basic:read',
  'minutes:minutes:readonly',
] as const;
function read(
  name: string,
  scope: Requirement,
  optional = '',
  required = '',
  also: Requirement[] = [],
): ReadOperation {
  return {
    name,
    requires: [scope, ...also],
    flags: [required, optional].join(' ').split(/ +/).filter(Boolean),
    required: required.split(' ').filter(Boolean),
  };
}

// 命令、参数和所需权限共用一个入口。Agent 只选择查询，不接触可执行文件、身份和输出方式。
export const officeCommands: readonly ReadOperation[] = [
  read(
    'drive +search',
    'search:docs:read',
    `query creator-ids original-creator-ids doc-types only-title opened-since opened-until created-since created-until edited-since edited-until sharer-ids chat-ids folder-tokens space-ids sort mine created-by-me ${paging}`,
  ),
  read('docs +search', 'search:docs:read', `query ${paging}`),
  read(
    'drive files list',
    'drive:drive:readonly',
    `folder-token direction order-by ${paging}`,
  ),
  read(
    'docs +fetch',
    'docx:document:readonly',
    'scope keyword start-block-id end-block-id max-depth detail doc-format context-before context-after',
    'doc',
  ),
  read(
    'wiki +space-list',
    ['wiki:space:retrieve', 'wiki:wiki:readonly'],
    paging,
  ),
  read('wiki +node-list', wikiNode, `parent-node-token ${paging}`, 'space-id'),
  read('wiki +node-get', wikiNode, 'space-id', 'node-token'),
  read('sheets +workbook-info', spreadsheet, '', sheet),
  read(
    'sheets +cells-get',
    spreadsheet,
    'sheet-id sheet-name skip-hidden',
    `${sheet} range`,
  ),
  read(
    'sheets +cells-search',
    spreadsheet,
    'sheet-id sheet-name range match-case match-entire-cell offset',
    `${sheet} find`,
  ),
  read('base +title-resolve', 'search:docs:read', '', 'title'),
  read(
    'base +table-list',
    ['base:table:read', 'bitable:app:readonly'],
    '',
    'base-token',
  ),
  read(
    'base +field-list',
    ['base:field:read', 'bitable:app:readonly'],
    '',
    baseTable,
  ),
  read(
    'base +view-list',
    ['base:view:read', 'bitable:app:readonly'],
    'limit offset',
    baseTable,
  ),
  read('base +record-get', baseRecords, 'field-id', `${baseTable} record-id`),
  read('base +record-list', baseRecords, records, baseTable),
  read(
    'base +record-search',
    baseRecords,
    records,
    `${baseTable} search-field keyword`,
  ),
  read(
    'contact +search-user',
    'contact:user:search',
    'query user-ids has-chatted exclude-external-users page-size',
  ),
  read(
    'contact +get-user',
    ['contact:user.basic_profile:readonly', 'contact:user.base:readonly'],
    'user-id',
  ),
  read('im +chat-search', chats, `query member-ids sort ${paging}`),
  read('im +chat-list', chats, `types sort ${paging}`),
  read('im +chat-members-list', 'im:chat.members:read', paging, 'chat-id'),
  read(
    'im +messages-search',
    'search:message',
    `${search} chat-id chat-type sender sender-type at-chatter-ids is-at-me include-attachment-type`,
  ),
  read(
    'im +chat-messages-list',
    groupMessages,
    `chat-id user-id order ${period} ${paging}`,
  ),
  read(
    'im +threads-messages-list',
    groupMessages,
    `order ${paging}`,
    'thread',
    [directMessages],
  ),
  read('im +messages-mget', groupMessages, '', 'message-ids', [directMessages]),
  read(
    'vc +search',
    'vc:meeting.search:read',
    `${search} organizer-ids participant-ids room-ids`,
  ),
  read('vc +detail', meeting, '', 'meeting-ids', ['vc:record:readonly']),
  read('vc +meeting-events', meeting, `${period} ${paging}`, 'meeting-id'),
  read('vc +meeting-list-active', meeting),
  read('vc +recording', 'vc:record:readonly', 'meeting-ids calendar-event-ids'),
  read(
    'minutes +search',
    'minutes:minutes.search:read',
    `${search} participant-ids owner-ids`,
  ),
  read(
    'minutes +detail',
    minute,
    'summary chapter todo keyword transcript',
    'minute-tokens',
  ),
  read('note +detail', 'vc:note:read', '', 'note-id'),
  read('note +transcript', 'vc:note:read', 'cursor-id', 'note-id'),
  read(
    'task +get-my-tasks',
    'task:task:read',
    'query complete created_at due-start due-end page-token',
  ),
  read(
    'task +get-related-tasks',
    'task:task:read',
    'created-by-me followed-by-me include-complete page-token',
  ),
  read(
    'task +search',
    'task:task:read',
    'query completed assignee creator follower due page-token',
  ),
  read('task tasks get', 'task:task:read', '', 'task-guid'),
  read('task subtasks list', 'task:task:read', paging, 'task-guid'),
  read(
    'task +tasklist-search',
    'task:tasklist:read',
    'query create-time creator page-token',
  ),
  read('task tasklists list', 'task:tasklist:read', paging),
  read(
    'task tasklists tasks',
    'task:tasklist:read',
    `${paging} completed created-from created-to`,
    'tasklist-guid',
    ['task:task:read'],
  ),
  read('task comments list', 'task:comment:read', paging, 'resource-id'),
  read('calendar +agenda', calendarRead, `calendar-id ${period}`),
  read(
    'calendar +search-event',
    calendarRead,
    `${search} attendee-ids calendar-id`,
  ),
  read('calendar +meeting', calendarRead, 'calendar-id', 'event-ids'),
  read(
    'calendar +list-attendees',
    calendarRead,
    `calendar-id type ${paging}`,
    'event-id',
  ),
  read(
    'calendar +freebusy',
    ['calendar:calendar.free_busy:read', 'calendar:calendar:readonly'],
    'user-id type min-duration',
    period,
  ),
  read('calendar calendars list', 'calendar:calendar:readonly', 'page-token'),
  read('calendar events get', calendarRead, '', 'calendar-id event-id'),
];

const booleanFlags = new Set(
  'only-title mine created-by-me has-chatted exclude-external-users is-at-me summary chapter todo transcript complete completed followed-by-me include-complete match-case match-entire-cell skip-hidden'.split(
    ' ',
  ),
);
const oneOf = new Map([
  ['im +chat-messages-list', ['chat-id', 'user-id']],
  ['vc +recording', ['meeting-ids', 'calendar-event-ids']],
  ['sheets +cells-get', ['sheet-id', 'sheet-name']],
  ['sheets +cells-search', ['sheet-id', 'sheet-name']],
]);

function isBooleanFlag(name: string, flag: string) {
  return (
    booleanFlags.has(flag) || (name === 'minutes +detail' && flag === 'keyword')
  );
}

// 帮助和执行共用登记表，避免把完整 CLI 中的写入、身份、文件或全局参数暴露为可用选项。
export function officeCommandHelp(command: string) {
  return officeCommands
    .filter((op) => op.name === command || op.name.startsWith(`${command} `))
    .map(({ name, flags, required }) => ({
      command: name,
      flags,
      required,
      exactlyOneOf: oneOf.get(name),
      boolean: flags.filter((flag) => isBooleanFlag(name, flag)),
      ...(flags.includes('start') && {
        time: 'ISO 8601 with timezone, e.g. 2026-01-01T09:00:00+08:00',
      }),
      ...(flags.includes('page-token') && {
        pagination:
          'Reuse the same filters and pass the returned page_token or next_token to --page-token.',
      }),
      ...(flags.includes('offset') && {
        pagination:
          'Pass the next numeric offset to --offset with the same filters.',
      }),
      ...(name === 'note +transcript' && {
        pagination: 'Pass next_cursor_id to --cursor-id when has_more is true.',
      }),
      ...(name === 'docs +fetch' && {
        scope:
          'full (default), outline, section with start-block-id, range with start-block-id or end-block-id, keyword with keyword. Use detail=with-ids to find block IDs.',
      }),
      ...(name === 'calendar +freebusy' && {
        type: 'busy, raw_busy, free, common_free. Use e.g. --min-duration=30m for free slots.',
      }),
    }));
}
const repeatable = new Set(['field-id', 'search-field', 'record-id']);
const plainId = /^[a-zA-Z0-9_][a-zA-Z0-9_.@+-]{0,190}$/;
const idFlags = new Set(
  'doc node-token spreadsheet-token base-token parent-node-token folder-token thread user-id table-id view-id record-id space-id note-id calendar-id task-guid tasklist-guid event-id meeting-id resource-id chat-id'.split(
    ' ',
  ),
);
const listFlags = new Set(
  'message-ids sender assignee creator follower folder-tokens minute-tokens'.split(
    ' ',
  ),
);
const numberLimits = new Map([
  ['limit', 50],
  ['offset', 100000],
  ['page-size', 20],
  ['max-depth', 10],
  ['context-before', 10],
  ['context-after', 10],
]);
const queryValue = z.union([
  z.string().max(300),
  z.number(),
  z.boolean(),
  z.null(),
]);
const filter = z.strictObject({
  logic: z.enum(['and', 'or']),
  conditions: z
    .array(
      z.tuple([
        z.string().max(128),
        z.string().max(30),
        z.union([queryValue, z.array(queryValue).max(20)]),
      ]),
    )
    .max(12),
});
const sort = z
  .array(z.strictObject({ field: z.string().max(128), desc: z.boolean() }))
  .max(10);

function validFlag(name: string, flag: string, value: string) {
  if (name === 'docs +fetch' && flag === 'end-block-id' && value === '-1')
    return true;
  if (
    !value ||
    value.length > 2048 ||
    /\p{Cc}/u.test(value) ||
    /^(?:[\s@-]|file:|https?:|\/)/i.test(value)
  )
    return false;
  if (flag === 'doc-format') return ['xml', 'markdown'].includes(value);
  if (flag === 'start-block-id' || flag === 'end-block-id')
    return /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (flag === 'chat-type') return ['group', 'p2p'].includes(value);
  if (flag === 'min-duration') {
    const duration = /^([1-9]\d{0,3})([mh])$/.exec(value);
    return (
      duration !== null &&
      Number(duration[1]) <= (duration[2] === 'h' ? 24 : 1440)
    );
  }
  if (flag === 'detail') return ['simple', 'with-ids', 'full'].includes(value);
  if (flag === 'scope')
    return ['outline', 'full', 'range', 'section', 'keyword'].includes(value);
  if (isBooleanFlag(name, flag)) return value === 'true' || value === 'false';
  if (flag === 'filter-json' || flag === 'sort-json') {
    try {
      return (flag === 'filter-json' ? filter : sort).safeParse(
        JSON.parse(value),
      ).success;
    } catch {
      return false;
    }
  }
  const max = numberLimits.get(flag);
  if (max !== undefined)
    return (
      /^\d{1,6}$/.test(value) &&
      Number(value) <= max &&
      (Number(value) > 0 || flag === 'offset' || flag === 'max-depth')
    );
  if (flag === 'page-token' || flag === 'cursor-id')
    return /^[\w+=/:.-]+$/.test(value);
  if (flag === 'range')
    return /^[A-Z]{1,3}[1-9]\d{0,5}(?::[A-Z]{1,3}[1-9]\d{0,5})?$/i.test(value);
  if (
    flag.endsWith('-ids') ||
    listFlags.has(flag) ||
    (name === 'im +messages-search' && flag === 'chat-id') ||
    (name === 'calendar +freebusy' && flag === 'user-id')
  ) {
    const parts = value.split(',');
    return parts.length <= 10 && parts.every((item) => plainId.test(item));
  }
  if (idFlags.has(flag)) return plainId.test(value);
  return value.length <= 256;
}

export type OfficeQuery = {
  operation: ReadOperation;
  args: string[];
  flags: ReadonlyMap<string, string>;
  requires: readonly Requirement[];
};
export function parseOfficeQuery(argv: readonly string[]): OfficeQuery | null {
  if (
    argv.length > 48 ||
    argv.length < 2 ||
    Buffer.byteLength(JSON.stringify(argv)) > 6000
  )
    return null;
  const parts = argv[0] === 'lark-cli' ? argv.slice(1) : argv;
  const start = parts.findIndex((arg) => arg.startsWith('--'));
  const name = (start < 0 ? parts : parts.slice(0, start)).join(' ');
  const operation = officeCommands.find((op) => op.name === name);
  if (!operation) return null;
  const args = name.split(' ');
  const flags = new Map<string, string>();
  for (let i = start; i >= 0 && i < parts.length; i++) {
    const match = /^--([a-z_-]+)(?:=(.*))?$/.exec(parts[i] ?? '');
    const key = match?.[1];
    if (
      !match ||
      !key ||
      !operation.flags.includes(key) ||
      (flags.has(key) && !repeatable.has(key))
    )
      return null;
    const boolean = isBooleanFlag(name, key);
    const value = match[2] ?? (boolean ? 'true' : parts[++i]);
    if (value === undefined || !validFlag(name, key, value)) return null;
    flags.set(key, value);
    args.push(`--${key}=${value}`);
  }
  if (!operation.required.every((key) => flags.has(key))) return null;
  if (name === 'docs +fetch') {
    const mode = flags.get('scope') ?? 'full';
    const startBlock = flags.has('start-block-id');
    const endBlock = flags.has('end-block-id');
    // 无效的节选参数不能被忽略后退化为全文读取。
    if (
      (mode === 'keyword') !== flags.has('keyword') ||
      (mode === 'section' && !startBlock) ||
      (mode === 'range' && !startBlock && !endBlock) ||
      (startBlock && mode !== 'range' && mode !== 'section') ||
      (endBlock && mode !== 'range') ||
      (mode === 'full' &&
        ['max-depth', 'context-before', 'context-after'].some((k) =>
          flags.has(k),
        ))
    )
      return null;
  }
  if (name === 'calendar calendars list') args.push('--page-size=50');
  // 任务快捷命令一次默认取 20 页，强制每次只取一页，后续页重新走权限和预算检查。
  if (name.startsWith('task +')) args.push('--page-limit=1');
  const exclusive = oneOf.get(name);
  if (exclusive && exclusive.filter((k) => flags.has(k)).length !== 1)
    return null;
  if (name.startsWith('im ') && name.includes('messages'))
    args.push('--no-reactions');
  if (operation.flags.includes('page-size') && !flags.has('page-size'))
    args.push('--page-size=10');
  if (operation.flags.includes('limit') && !flags.has('limit')) {
    flags.set('limit', '20');
    args.push('--limit=20');
  }
  const requires = [...operation.requires];
  if (
    name === 'minutes +detail' &&
    ['transcript', 'todo', 'chapter', 'keyword', 'summary'].some(
      (k) => flags.get(k) === 'true',
    )
  ) {
    requires.push('minutes:minutes.artifacts:read');
    if (
      flags.get('transcript') === 'true' &&
      flags.get('minute-tokens')?.includes(',')
    )
      return null;
  }
  // 搜索快捷命令还会批量取正文。没有限定消息类型时，不能仅凭一种消息的细分授权读取另一种。
  if (name === 'im +messages-search') {
    const type = flags.get('chat-type');
    if (type !== 'group') requires.push(directMessages);
    if (type !== 'p2p') requires.push(groupMessages);
  }
  if (name === 'im +chat-messages-list') {
    // chat-id 同样可以指向私聊，单凭 ID 不能把它当作群聊。按用户定位的查询仅需私聊权限。
    if (flags.has('user-id')) requires[0] = directMessages;
    else requires.push(directMessages);
  }
  return { operation, flags, args, requires };
}

export function requiredOfficeScopes(
  query: OfficeQuery,
  granted: readonly string[],
) {
  const selected: string[] = [];
  for (const requirement of query.requires) {
    const choices =
      typeof requirement === 'string' ? [requirement] : requirement;
    const scope = choices.find((s) => granted.includes(s));
    if (!scope) return null;
    if (!selected.includes(scope)) selected.push(scope);
  }
  return selected;
}
