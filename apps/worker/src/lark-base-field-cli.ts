import {
  authorizeLarkGroupBaseWrite,
  claimLarkToolWrite,
  finishLarkToolWrite,
  getLarkBaseFieldWriteCheckpoint,
  larkBaseFieldCreateAction,
  type PrismaClient,
} from '@deepauto/db';
import { z } from 'zod';
import {
  cliError,
  type LarkBaseCliPilot,
  matchesBotProfile,
  missingScope,
  parseJson,
  runCli,
} from './lark-base-cli';
import {
  type LarkBaseFieldRequest,
  safeBaseModelData,
} from './lark-base-request';
import type { LarkChatConfiguration, LarkChatInput } from './lark-chat-agent';

const token = z.string().regex(/^[\w-]{8,128}$/u);
const tableId = z.string().regex(/^tbl[\w-]{5,125}$/u);
const fieldId = z.string().regex(/^fld[\w-]{3,125}$/u);
const resourceName = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (name) =>
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) && safeBaseModelData(name),
  );
const folderPage = z.object({
  files: z.array(
    z.object({
      type: z.string(),
      name: z.string(),
      token,
    }),
  ),
  has_more: z.boolean(),
  next_page_token: z.string().min(1).max(2_048).optional(),
});
const baseMetadata = z.object({
  app: z.object({
    app_token: token,
    name: resourceName,
    is_advanced: z.boolean(),
  }),
});
const tablePage = z.object({
  tables: z.array(
    z
      .object({
        id: tableId.optional(),
        table_id: tableId.optional(),
        name: resourceName,
      })
      .transform((table, context) => {
        const id = table.id ?? table.table_id;
        if (
          !id ||
          (table.id && table.table_id && table.id !== table.table_id)
        ) {
          context.addIssue({
            code: 'custom',
            message: 'Invalid table identity',
          });
          return z.NEVER;
        }
        return { id, name: table.name };
      }),
  ),
  total: z.number().int().nonnegative(),
});
const fieldPage = z.object({
  fields: z.array(
    z
      .object({
        id: fieldId.optional(),
        field_id: fieldId.optional(),
        name: z.string(),
      })
      .transform((field, context) => {
        const id = field.id ?? field.field_id;
        if (
          !id ||
          (field.id && field.field_id && field.id !== field.field_id)
        ) {
          context.addIssue({
            code: 'custom',
            message: 'Invalid field identity',
          });
          return z.NEVER;
        }
        return { id, name: field.name };
      }),
  ),
  total: z.number().int().nonnegative(),
});
const createdField = z.object({
  created: z.literal(true),
  field: z.object({
    id: fieldId.optional(),
    field_id: fieldId.optional(),
    name: z.string(),
    type: z.literal('text'),
  }),
});
const botEnvelope = z.object({
  ok: z.literal(true),
  identity: z.literal('bot'),
  data: z.unknown(),
});

const resend = '请带上目标重发完整的新增字段指令。';
const botScopes = [
  'drive:drive:readonly',
  'space:document:retrieve',
  'bitable:app:readonly',
  'base:app:read',
  'base:table:read',
  'base:field:read',
  'base:field:create',
];
const outOfScope = '这个 Base 或数据表不在本期字段写入范围内。';
const pending =
  '同一数据表的同名字段已有写入正在处理或待核对。请先检查飞书表结构。';
const unknown = '字段创建结果待核对，请先检查飞书表结构，避免重复创建。';

type Bot = (...args: string[]) => ReturnType<typeof runCli>;

function botData(receipt: Awaited<ReturnType<Bot>>): unknown {
  if (receipt.code !== 0) return;
  const envelope = botEnvelope.safeParse(parseJson(receipt.stdout));
  return envelope.success ? envelope.data.data : undefined;
}

function botScopeFailure(
  receipt: Awaited<ReturnType<Bot>>,
): string | undefined {
  const error = cliError(receipt);
  if (!error || !missingScope(error)) return;
  const scopes = botScopes.filter((scope) =>
    error.missing_scopes?.includes(scope),
  );
  return (
    '飞书应用缺少 API 权限。' +
    (scopes.length
      ? '请在开放平台核对 ' + scopes.join('、') + '。'
      : '请在开放平台核对试点应用权限。')
  );
}

async function findBaseInFolder(
  bot: Bot,
  folderToken: string,
  baseName: string,
  literalBaseName?: string,
): Promise<{ appToken: string; name: string } | { reply: string }> {
  const seen = new Set<string>();
  const matches = new Map<string, { appToken: string; name: string }>();
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const receipt = await bot(
      'drive',
      'files',
      'list',
      '--params=' +
        JSON.stringify({
          folder_token: folderToken,
          page_size: 200,
          page_token: pageToken,
        }),
    );
    const parsed = folderPage.safeParse(botData(receipt));
    if (!parsed.success)
      return {
        reply:
          botScopeFailure(receipt) ?? '飞书应用暂时无法完整读取试点文件夹。',
      };
    for (const file of parsed.data.files) {
      if (
        file.type === 'bitable' &&
        (file.name === baseName || file.name === literalBaseName)
      )
        matches.set(JSON.stringify([file.token, file.name]), {
          appToken: file.token,
          name: file.name,
        });
    }
    if (matches.size > 1)
      return {
        reply:
          (literalBaseName
            ? '试点文件夹有多个匹配的 Base'
            : '试点文件夹有多个同名 Base') +
          '，请发带 table= 的链接。' +
          resend,
      };
    if (!parsed.data.has_more) {
      return (
        matches.values().next().value ?? {
          reply:
            '试点文件夹里未找到同名 Base。请补充所属 Base 的名称，或发带 table= 的链接。' +
            resend,
        }
      );
    }
    pageToken = parsed.data.next_page_token;
    if (!pageToken || seen.has(pageToken)) break;
    seen.add(pageToken);
  }
  return {
    reply: '试点文件夹清单未能完整分页。请发带 table= 的数据表链接。' + resend,
  };
}

async function readSchemaList<K extends 'tables' | 'fields'>(
  bot: Bot,
  args: string[],
  key: K,
  schema: z.ZodType<
    { total: number } & Record<K, Array<{ id: string; name: string }>>
  >,
): Promise<{ items: Array<{ id: string; name: string }> } | { reply: string }> {
  const items = new Map<string, { id: string; name: string }>();
  const limit = 100;
  let total: number | undefined;
  for (let page = 0; page < 20; page++) {
    const receipt = await bot(
      ...args,
      '--offset=' + items.size,
      '--limit=' + limit,
    );
    const parsed = schema.safeParse(botData(receipt));
    if (!parsed.success)
      return {
        reply:
          botScopeFailure(receipt) ??
          '飞书应用暂时无法读取目标的' +
            (key === 'tables' ? '数据表清单。' : '字段清单。'),
      };
    const batch = parsed.data[key];
    // CLI 1.0.98 can substitute the current page length for an absent total.
    // A full page at the reported total still needs terminal evidence.
    if (
      batch.length === 0 &&
      total !== undefined &&
      items.size === total &&
      (parsed.data.total === 0 || parsed.data.total === total)
    )
      return { items: [...items.values()] };
    if (total !== undefined && total !== parsed.data.total) break;
    total = parsed.data.total;
    const previousCount = items.size;
    for (const item of batch) items.set(item.id, item);
    if (items.size !== previousCount + batch.length || items.size > total)
      break;
    if (items.size === total && batch.length < limit)
      return { items: [...items.values()] };
    if (batch.length === 0) break;
  }
  return {
    reply:
      '飞书返回的' +
      (key === 'tables' ? '数据表' : '字段') +
      '清单不完整，请先核对表结构。',
  };
}

type PermissionCheck = (
  appToken: string,
) => Promise<{ allowed: true } | { reply: string }>;

export async function handleLarkBaseFieldCli(
  prisma: PrismaClient,
  configuration: LarkChatConfiguration,
  input: LarkChatInput,
  pilot: LarkBaseCliPilot,
  request: LarkBaseFieldRequest,
  checkPermission: PermissionCheck,
  execute: typeof runCli = runCli,
): Promise<string> {
  const { fieldTable } = pilot;
  const scope = {
    invocationId: input.invocationId,
    workspaceId: configuration.workspaceId,
    actorId: input.actorId,
    appId: configuration.appId,
    tenantKey: configuration.tenantKey,
    group: {
      chatId: pilot.chatId,
      conversationKey: input.conversationKey,
      senderOpenId: input.senderOpenId,
    },
  };
  if (
    input.chatType !== 'group' ||
    input.chatId !== pilot.chatId ||
    input.workspaceId !== configuration.workspaceId ||
    !configuration.allowedGroupChatIds?.includes(pilot.chatId) ||
    !(await authorizeLarkGroupBaseWrite(prisma, scope))
  )
    return '只有试点群里已授权的工作区操作员和管理员可以新增字段。';
  if (!fieldTable) return '试点群暂未配置可新增字段的数据表。';
  if (
    request.link &&
    (request.link.appToken !== fieldTable.appToken ||
      request.link.tableId !== fieldTable.tableId)
  )
    return outOfScope;
  if (!request.link && (!pilot.folderToken || !request.baseName))
    return '试点文件夹未配置，请发带 table= 的数据表链接。' + resend;

  const profileArgs = ['--profile=' + pilot.profile];
  if (!(await matchesBotProfile(execute, profileArgs, scope.appId)))
    return '试点 CLI profile 不可用，请联系试点管理员核对专用机器人配置。';
  const bot: Bot = (...args) =>
    execute([...profileArgs, ...args, '--as', 'bot', '--format=json']).catch(
      () => ({ code: null, stdout: '', stderr: '' }),
    );

  let resolvedBaseName = request.baseName;
  if (!request.link && pilot.folderToken && request.baseName) {
    const found = await findBaseInFolder(
      bot,
      pilot.folderToken,
      request.baseName,
      request.literalBaseName,
    );
    if ('reply' in found) return found.reply;
    if (found.appToken !== fieldTable.appToken) return outOfScope;
    resolvedBaseName = found.name;
  }
  const baseArgs = ['--base-token=' + fieldTable.appToken];
  const tables = await readSchemaList(
    bot,
    ['base', '+table-list', ...baseArgs],
    'tables',
    tablePage,
  );
  if ('reply' in tables) return tables.reply;
  const candidates = tables.items.filter((table) => {
    if (request.link) return table.id === request.link.tableId;
    return request.tableName ? table.name === request.tableName : true;
  });
  if (candidates.length !== 1)
    return '无法定位唯一数据表，请补充数据表名或发带 table= 的链接。' + resend;
  const table = candidates[0]!;
  if (table.id !== fieldTable.tableId) return outOfScope;
  const appToken = fieldTable.appToken;
  async function readBaseMetadata(): Promise<
    { base: z.infer<typeof baseMetadata>['app'] } | { reply: string }
  > {
    const receipt = await bot(
      'api',
      'GET',
      '/open-apis/bitable/v1/apps/' + appToken,
    );
    const metadata = baseMetadata.safeParse(botData(receipt));
    if (!metadata.success || metadata.data.app.app_token !== appToken)
      return {
        reply:
          botScopeFailure(receipt) ??
          '飞书应用暂时无法核验目标 Base 的高级权限状态。',
      };
    return { base: metadata.data.app };
  }
  const metadata = await readBaseMetadata();
  if ('reply' in metadata) return metadata.reply;
  const base = metadata.base;
  const fullNameMatches =
    resolvedBaseName === base.name ||
    (!resolvedBaseName && !request.inlineNames) ||
    (request.link &&
      (request.literalBaseName === base.name ||
        (!request.tableName &&
          !request.baseNameOnly &&
          resolvedBaseName === table.name)));
  const inlineNames = request.inlineNames;
  if (
    (request.tableName && request.tableName !== table.name) ||
    (!fullNameMatches &&
      !(
        request.link &&
        inlineNames?.baseName === base.name &&
        (inlineNames.label === base.name || inlineNames.label === table.name)
      )) ||
    (request.label &&
      request.label !== base.name &&
      request.label !== table.name)
  )
    return '消息里的名称和链接未指向同一张表。' + resend;

  const permission = await checkPermission(fieldTable.appToken);
  if ('reply' in permission) return permission.reply;
  const unverifiableEditor =
    '当前无法确认普通编辑者有权限管理这张表的字段，请联系试点管理员核对表结构权限。';
  if (base.is_advanced || !pilot.fieldEditorsVerified)
    return unverifiableEditor;

  const target = JSON.stringify([
    fieldTable.appToken,
    fieldTable.tableId,
    request.name.normalize('NFC'),
  ]);
  const checkpoint = request.type
    ? await getLarkBaseFieldWriteCheckpoint(prisma, scope, target)
    : null;
  const fieldArgs = [...baseArgs, '--table-id=' + fieldTable.tableId];
  const fields = await readSchemaList(
    bot,
    ['base', '+field-list', ...fieldArgs],
    'fields',
    fieldPage,
  );
  if ('reply' in fields) return fields.reply;
  if (
    fields.items.some(
      (field) => field.name.normalize('NFC') === request.name.normalize('NFC'),
    )
  )
    return (
      '「' +
      table.name +
      '」已经有同名字段「' +
      request.name +
      '」。\n' +
      fieldTable.url
    );
  if (!request.type)
    return '要新增的「' + request.name + '」是文本字段吗？' + resend;
  if (checkpoint?.state === 'CLAIMED' || checkpoint?.state === 'UNKNOWN')
    return pending;

  // Field pagination can take long enough for the provider permissions to change.
  const [currentMetadata, currentPermission] = await Promise.all([
    readBaseMetadata(),
    checkPermission(appToken),
  ]);
  if ('reply' in currentMetadata) return currentMetadata.reply;
  if ('reply' in currentPermission) return currentPermission.reply;
  if (currentMetadata.base.is_advanced) return unverifiableEditor;
  if (currentMetadata.base.name !== base.name)
    return '目标 Base 名称已变化。' + resend;

  const field = { name: request.name, type: request.type };
  const claim = await claimLarkToolWrite(prisma, {
    ...scope,
    action: larkBaseFieldCreateAction,
    target,
    payload: field,
    previousFieldWriteId: checkpoint?.id ?? null,
    cipher: configuration.cipher,
  });
  if (!claim)
    return '本条消息未能领取写入，可能已处理、授权变化或有并发写入。请先核对飞书表结构。';

  const receipt = await bot(
    'base',
    '+field-create',
    ...fieldArgs,
    '--json=' + JSON.stringify(field),
  );
  const parsed = createdField.safeParse(botData(receipt));
  const written = parsed.success ? parsed.data.field : undefined;
  const id = written?.id ?? written?.field_id;
  const succeeded = Boolean(
    id &&
      written?.name === field.name &&
      (!written.id || !written.field_id || written.id === written.field_id),
  );
  const rejection = !succeeded
    ? (botScopeFailure(receipt) ??
      (cliError(receipt)?.code === 91403
        ? '飞书应用没有在目标数据表新增字段的权限，请核对应用在该表的结构编辑权。'
        : undefined))
    : undefined;
  const recorded = await finishLarkToolWrite(prisma, {
    ...claim,
    workspaceId: scope.workspaceId,
    actorId: scope.actorId,
    succeeded,
    rejected: rejection ? true : undefined,
    result: succeeded
      ? { outcome: 'created', fieldId: id }
      : { outcome: rejection ? 'application_permission_denied' : 'unknown' },
    cipher: configuration.cipher,
  }).then(
    () => true,
    () => false,
  );
  if (!recorded || !succeeded) return (recorded && rejection) || unknown;
  return (
    '已在 Base「' +
    base.name +
    '」的数据表「' +
    table.name +
    '」新增文本字段「' +
    request.name +
    '」。\n' +
    fieldTable.url
  );
}
