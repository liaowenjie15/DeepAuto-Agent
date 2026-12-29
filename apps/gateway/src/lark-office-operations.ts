import { createHash, randomBytes } from 'node:crypto';
import {
  isLarkOfficeDocumentUrl,
  isSafeExecutionSummary,
  type LarkOfficePilot,
  type LarkOfficeRequest,
  larkOfficeRawDocumentPath,
  officeResourceToken,
} from '@deepauto/contracts';
import {
  auditLarkOfficeRead,
  claimLarkOfficeTransfer,
  claimLarkToolWrite,
  createLarkOAuthState,
  type ExecutionRunIdentity,
  finishLarkOfficeTransfer,
  finishLarkToolWrite,
  getActiveLarkOfficeExecution,
  getLarkBaseFieldWriteCheckpoint,
  getLarkOfficeTransfer,
  getLarkUserAccessToken,
  getRetainedLarkOAuthScopes,
  type LarkOfficeExecution,
  type LarkTokenCipher,
  larkBaseFieldCreateAction,
  larkDocumentPermissionScope,
  larkOfficeDocCreateAction,
  officeTransferOptions,
  type PrismaClient,
  renewLarkOfficeTransfer,
} from '@deepauto/db';
import type {
  createLarkOAuthProvider,
  LarkOfficeCli,
  OfficeCliIdentity,
  OfficeCliResult,
} from '@deepauto/lark';
import { z } from 'zod';

type OfficeConfiguration = {
  pilot: LarkOfficePilot;
  oauth: ReturnType<typeof createLarkOAuthProvider>;
  cli: LarkOfficeCli;
  cipher: LarkTokenCipher;
  botOpenId: string;
};

type OfficeBinding = {
  executionId: string;
  attemptId: string;
  run: ExecutionRunIdentity;
};
type Result =
  | { ok: boolean; text: string; ephemeral?: boolean }
  | { ok: true; sharedDocument: string };
type TransferScope = Parameters<typeof getLarkOfficeTransfer>[1];

const missingPermission =
  '权限校验未通过。请核对飞书 OAuth scope、试点应用权限以及目标资源的授权。';
const pending = '操作结果待核对，请检查飞书中的目标资源。';
const userReadScopes = ['docx:document:readonly'];
const folderUserScopes = [
  larkDocumentPermissionScope,
  'docx:document:create',
  'drive:drive.metadata:readonly',
];
const oauthScopes = [
  ...folderUserScopes,
  ...userReadScopes,
  'bitable:app:readonly',
];
const fieldId = z.string().regex(/^fld[A-Za-z0-9_]{3,125}$/);
const fieldArguments = z.strictObject({
  name: z.string(),
  type: z.literal('text'),
});

export function officePolicyHash(
  pilot: LarkOfficePilot,
  request: LarkOfficeRequest,
) {
  return createHash('sha256')
    .update(JSON.stringify([pilot.memberId, pilot.groupChatId, request]))
    .digest('hex');
}

export function isSingleOfficeDocument(text: string, url: string) {
  const links = text.match(/https?:\/\/[^\s<>"'，。；！？、]+/giu);
  return (
    links?.length === 1 && links[0] === url && isLarkOfficeDocumentUrl(url)
  );
}

function ok(text: string): Result {
  return { ok: true, text };
}

function denied(text = missingPermission): Result {
  return { ok: false, text };
}

function data(result: OfficeCliResult) {
  return result.status === 'ok' ? result.data : undefined;
}

function commandFlags(args: string[], command: string[], allowed: string[]) {
  if (command.some((value, index) => args[index] !== value)) return null;
  const flags = new Map<string, string>();
  for (let index = command.length; index < args.length; index++) {
    const arg = args[index]!;
    const equals = arg.indexOf('=');
    const key = equals < 0 ? arg : arg.slice(0, equals);
    const value = equals < 0 ? args[++index] : arg.slice(equals + 1);
    if (!allowed.includes(key) || !value || flags.has(key)) return null;
    flags.set(key, value);
  }
  return flags;
}

export function matchesLarkOfficeCommand(
  request: LarkOfficeRequest,
  args: string[],
) {
  if (request.operation === 'read') {
    return (
      args.length === 3 &&
      args[0] === 'api' &&
      args[1] === 'GET' &&
      args[2] === larkOfficeRawDocumentPath(request.url)
    );
  }
  if (request.operation === 'create') {
    const flags = commandFlags(
      args,
      ['docs', '+create'],
      ['--parent-token', '--title', '--doc-format', '--content'],
    );
    return (
      flags?.get('--parent-token') === request.folderToken &&
      flags.get('--title') === request.title &&
      flags.get('--doc-format') === request.format &&
      flags.get('--content') === request.content
    );
  }
  const flags = commandFlags(
    args,
    ['base', '+field-create'],
    ['--base-token', '--table-id', '--json'],
  );
  if (
    flags?.get('--base-token') !== request.appToken ||
    flags.get('--table-id') !== request.tableId
  )
    return false;
  try {
    const field = fieldArguments.parse(JSON.parse(flags.get('--json') ?? ''));
    return field.name === request.name;
  } catch {
    return false;
  }
}

export function createLarkOfficeOperations(
  prisma: PrismaClient,
  configuration: OfficeConfiguration,
) {
  const { pilot, oauth, cli, cipher } = configuration;
  const bot = (...args: string[]) => cli.execute(args, 'bot');

  async function accessToken(
    scope: TransferScope,
    requiredScopes: readonly string[],
  ) {
    const token = await getLarkUserAccessToken(prisma, {
      ...scope,
      expectedOpenId: scope.senderOpenId,
      requiredScopes,
      cipher,
      refresh: oauth.refresh,
    });
    if (!token) return null;
    const identity = await oauth.getIdentity(token);
    if (
      identity.openId !== scope.senderOpenId ||
      identity.tenantKey !== scope.tenantKey
    )
      return null;
    return { userAccessToken: token };
  }

  async function authorized(
    identity: OfficeCliIdentity,
    token: string,
    type: 'docx' | 'file' | 'bitable',
    action: 'view' | 'edit',
  ) {
    const result = await cli.execute(
      [
        'drive',
        'permission.members',
        'auth',
        '--params=' + JSON.stringify({ token, type, action }),
      ],
      identity,
    );
    const parsed = z
      .object({ auth_result: z.literal(true) })
      .safeParse(data(result));
    return parsed.success;
  }

  function requestFor(
    execution: Pick<
      LarkOfficeExecution,
      'instruction' | 'contextSource' | 'chatType'
    >,
  ) {
    const request = pilot.requests.find(
      ({ text }) => text === execution.instruction,
    );
    if (
      !request ||
      officePolicyHash(pilot, request) !== execution.contextSource ||
      (request.operation === 'read' &&
        request.identity === 'user' &&
        execution.chatType !== 'P2P')
    )
      return null;
    return request;
  }

  async function active(binding: OfficeBinding, expected: LarkOfficeExecution) {
    const execution = await getActiveLarkOfficeExecution(prisma, binding);
    return execution?.invocationId === expected.invocationId &&
      requestFor(execution)
      ? execution
      : null;
  }

  async function ownerOf(
    identity: OfficeCliIdentity,
    token: string,
    type: 'folder' | 'docx',
  ) {
    const result = await cli.execute(
      [
        'drive',
        'metas',
        'batch_query',
        '--params=' + JSON.stringify({ user_id_type: 'open_id' }),
        '--data=' +
          JSON.stringify({
            request_docs: [{ doc_token: token, doc_type: type }],
          }),
      ],
      identity,
    );
    const parsed = z
      .object({
        metas: z
          .array(
            z.object({
              doc_token: z.literal(token),
              doc_type: z.literal(type),
              owner_id: z.string().min(1),
            }),
          )
          .length(1),
        failed_list: z.array(z.unknown()).length(0).optional(),
      })
      .safeParse(data(result));
    return parsed.success ? parsed.data.metas[0]?.owner_id : undefined;
  }

  async function getFolderAccess(scope: TransferScope, folderToken: string) {
    const identity = await accessToken(scope, folderUserScopes);
    if (!identity) return false;
    const [userOwner, botOwner] = await Promise.all([
      ownerOf(identity, folderToken, 'folder'),
      ownerOf('bot', folderToken, 'folder'),
    ]);
    if (!userOwner || !botOwner || userOwner !== botOwner) return false;
    const appId = scope.appId;
    const [user, app] = await Promise.all([
      userOwner === scope.senderOpenId ||
        authorized(identity, folderToken, 'file', 'edit'),
      botOwner === configuration.botOpenId ||
        botOwner === appId ||
        authorized('bot', folderToken, 'file', 'edit'),
    ]);
    return user && app;
  }

  async function read(
    request: Extract<LarkOfficeRequest, { operation: 'read' }>,
    execution: LarkOfficeExecution,
    binding: OfficeBinding,
    answer: (body: string) => Promise<string | null>,
  ): Promise<Result> {
    if (!isSingleOfficeDocument(execution.instruction, request.url))
      return denied();
    const documentId = new URL(request.url).pathname.slice('/docx/'.length);
    const identity = await accessToken(
      execution,
      request.identity === 'user'
        ? userReadScopes
        : [larkDocumentPermissionScope],
    );
    if (!identity)
      return denied(
        '请在机器人私聊发送 /office-authorize，完成授权后重发本次请求。',
      );
    if (
      request.identity === 'bot' &&
      !(await authorized(identity, documentId, 'docx', 'view'))
    )
      return denied();
    if (!(await active(binding, execution))) return denied();
    await auditLarkOfficeRead(
      prisma,
      execution,
      request.identity,
      'authorized',
    );
    // The rich-document shortcut in lark-cli can write large HTML block
    // references to disk. The plain Docx API returns just this document's text.
    const raw = await cli.execute(
      ['api', 'GET', larkOfficeRawDocumentPath(request.url)],
      request.identity === 'bot' ? 'bot' : identity,
    );
    const parsed = z
      .object({ content: z.string().min(1) })
      .safeParse(data(raw));
    if (!parsed.success)
      return denied('飞书暂时无法读取该测试文档，或结果超过办公试点上限。');
    const { content } = parsed.data;
    if (
      Buffer.byteLength(content) > 24 * 1024 ||
      !isSafeExecutionSummary(content) ||
      !(await active(binding, execution))
    )
      return denied('文档无法用于本次回复，或授权已变化。');
    await auditLarkOfficeRead(prisma, execution, request.identity, 'returned');
    if (!(await active(binding, execution))) return denied();
    if (request.identity === 'bot')
      return { ok: true, sharedDocument: content };
    const text = await answer(content);
    return text
      ? { ok: true, text, ephemeral: true }
      : denied('未能根据测试文档生成回复。');
  }

  async function create(
    request: Extract<LarkOfficeRequest, { operation: 'create' }>,
    execution: LarkOfficeExecution,
    binding: OfficeBinding,
  ): Promise<Result> {
    if (
      !execution.canWrite ||
      !(await getFolderAccess(execution, request.folderToken))
    )
      return denied();
    if (!(await active(binding, execution))) return denied();
    const claim = await claimLarkToolWrite(prisma, {
      ...execution,
      cipher,
      office: binding,
      action: larkOfficeDocCreateAction,
      target: JSON.stringify([request.folderToken, request.title]),
      payload: {
        title: request.title,
        format: request.format,
        content: request.content,
        recipient: execution.senderOpenId,
      },
    });
    if (!claim) return denied(pending);
    const receipt = await bot(
      'docs',
      '+create',
      '--parent-token=' + request.folderToken,
      '--title=' + request.title,
      '--doc-format=' + request.format,
      '--content=' + request.content,
    );
    const parsed = z
      .object({
        document: z.object({
          document_id: officeResourceToken,
          url: z.string().max(512),
        }),
      })
      .safeParse(data(receipt));
    const document = parsed.success ? parsed.data.document : null;
    const result =
      document && isLarkOfficeDocumentUrl(document.url, document.document_id)
        ? {
            documentId: document.document_id,
            url: document.url,
            folderToken: request.folderToken,
            recipient: execution.senderOpenId,
            code: randomBytes(32).toString('base64url'),
          }
        : null;
    await finishLarkToolWrite(prisma, {
      ...execution,
      ...claim,
      cipher,
      succeeded: Boolean(result),
      rejected: receipt.status === 'denied' ? true : undefined,
      ...(result
        ? {
            result,
            officeConfirmation: {
              ...execution,
              ...claim,
              ...result,
              expiresAt: new Date(Date.now() + 30 * 60_000),
            },
          }
        : document
          ? { result: { documentId: document.document_id } }
          : {}),
    });
    return result
      ? ok('文档已创建，原会话将收到所有权确认。')
      : denied(receipt.status === 'denied' ? missingPermission : pending);
  }

  async function matchesBasePermissions(
    request: Extract<LarkOfficeRequest, { operation: 'field' }>,
    execution: LarkOfficeExecution,
  ) {
    const identity = await accessToken(execution, [
      larkDocumentPermissionScope,
      'bitable:app:readonly',
    ]);
    if (!identity) return false;
    const [user, app, metadata] = await Promise.all([
      authorized(identity, request.appToken, 'bitable', 'edit'),
      authorized('bot', request.appToken, 'bitable', 'edit'),
      bot('api', 'GET', '/open-apis/bitable/v1/apps/' + request.appToken),
    ]);
    // For the explicitly verified test table only, an ordinary editor may
    // manage fields while advanced permission is disabled.
    return (
      user &&
      app &&
      request.fieldEditorsVerified &&
      z
        .object({
          app: z.object({
            app_token: z.literal(request.appToken),
            is_advanced: z.literal(false),
          }),
        })
        .safeParse(data(metadata)).success
    );
  }

  async function findFields(
    request: Extract<LarkOfficeRequest, { operation: 'field' }>,
  ) {
    const endpoint = `/open-apis/bitable/v1/apps/${request.appToken}/tables/${request.tableId}/fields`;
    const fields = new Map<string, { id: string; type: number }>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const params = {
        page_size: 100,
        ...(cursor ? { page_token: cursor } : {}),
      };
      const result = await bot(
        'api',
        'GET',
        endpoint,
        `--params=${JSON.stringify(params)}`,
      );
      const parsed = z
        .object({
          items: z.array(
            z.object({
              field_id: fieldId,
              field_name: z.string(),
              type: z.number().int(),
            }),
          ),
          has_more: z.boolean(),
          page_token: z.string().min(1).max(2_048).optional(),
        })
        .safeParse(data(result));
      if (!parsed.success) return null;
      for (const field of parsed.data.items) {
        if (seen.has(field.field_id)) return null;
        seen.add(field.field_id);
        if (field.field_name.normalize('NFC') === request.name) {
          fields.set(field.field_id, { id: field.field_id, type: field.type });
        }
      }
      if (!parsed.data.has_more) return [...fields.values()];
      cursor = parsed.data.page_token;
      if (!cursor) return null;
    }
    return null;
  }

  async function addField(
    request: Extract<LarkOfficeRequest, { operation: 'field' }>,
    execution: LarkOfficeExecution,
    binding: OfficeBinding,
  ): Promise<Result> {
    if (
      !execution.canWrite ||
      !(await matchesBasePermissions(request, execution))
    )
      return denied();
    const target = JSON.stringify([
      request.appToken,
      request.tableId,
      request.name,
    ]);
    const checkpoint = await getLarkBaseFieldWriteCheckpoint(
      prisma,
      execution,
      target,
    );
    const fields = await findFields(request);
    if (!fields) return denied('无法完整读取试点表的字段结构。');
    if (fields.length) {
      const field = fields[0];
      return fields.length === 1 && field?.type === 1
        ? ok(`同名文本字段「${request.name}」已存在（${field.id}）。`)
        : denied('同名字段与要求的文本类型冲突，或表里有多个同名字段。');
    }
    if (checkpoint?.state === 'CLAIMED' || checkpoint?.state === 'UNKNOWN')
      return denied(pending);
    if (
      !(await matchesBasePermissions(request, execution)) ||
      !(await active(binding, execution))
    )
      return denied();
    const payload = { name: request.name, type: 'text' };
    const claim = await claimLarkToolWrite(prisma, {
      ...execution,
      cipher,
      office: binding,
      action: larkBaseFieldCreateAction,
      target,
      payload,
      previousFieldWriteId: checkpoint?.id ?? null,
    });
    if (!claim) return denied(pending);
    const receipt = await bot(
      'base',
      '+field-create',
      '--base-token=' + request.appToken,
      '--table-id=' + request.tableId,
      '--json=' + JSON.stringify(payload),
    );
    const created = z
      .object({
        created: z.literal(true),
        field: z.object({
          id: fieldId.optional(),
          field_id: fieldId.optional(),
          name: z.literal(request.name),
          type: z.literal('text'),
        }),
      })
      .safeParse(data(receipt));
    const field = created.success ? created.data.field : undefined;
    const id = field?.id ?? field?.field_id;
    const createdId =
      id && (!field?.id || !field.field_id || field.id === field.field_id)
        ? id
        : undefined;
    let verifiedId: string | undefined;
    if (createdId) {
      // Read the field from the same Base API as the create command.
      const readback = await bot(
        'base',
        '+field-get',
        `--base-token=${request.appToken}`,
        `--table-id=${request.tableId}`,
        `--field-id=${createdId}`,
      );
      const verified = z
        .object({
          field: z.object({
            id: z.literal(createdId),
            name: z.literal(request.name),
            type: z.literal('text'),
          }),
        })
        .safeParse(data(readback));
      if (verified.success) verifiedId = verified.data.field.id;
    }
    const observed =
      verifiedId || receipt.status === 'denied'
        ? null
        : await findFields(request);
    const observedField =
      observed?.length === 1 && observed[0]?.type === 1
        ? observed[0]
        : undefined;
    if (createdId && observedField?.id === createdId) verifiedId = createdId;
    await finishLarkToolWrite(prisma, {
      ...execution,
      ...claim,
      cipher,
      succeeded: Boolean(verifiedId),
      rejected: receipt.status === 'denied' ? true : undefined,
      result: verifiedId
        ? { ...payload, fieldId: verifiedId }
        : observedField
          ? { ...payload, observedFieldId: observedField.id }
          : undefined,
    });
    if (verifiedId)
      return ok(`已新增并核对文本字段「${request.name}」（${verifiedId}）。`);
    if (receipt.status === 'denied') return denied();
    if (observedField)
      return denied('当前表里已读到同名文本字段，创建回执待核对。');
    return denied(pending);
  }

  return {
    requestFor,
    async execute(
      binding: OfficeBinding,
      execution: LarkOfficeExecution,
      args: string[],
      answer: (body: string) => Promise<string | null>,
    ): Promise<Result> {
      const request = requestFor(execution);
      if (!request || !matchesLarkOfficeCommand(request, args))
        return denied('命令不符合本次试点请求的已授权参数。');
      const usesBot =
        request.operation !== 'read' || request.identity === 'bot';
      if (!(await cli.verified(usesBot)))
        return denied('办公 CLI 版本或飞书应用配置未通过校验。');
      if (request.operation === 'read')
        return read(request, execution, binding, answer);
      if (request.operation === 'create')
        return create(request, execution, binding);
      return addField(request, execution, binding);
    },
    async confirm(
      scope: TransferScope,
      code: string,
      renew = false,
    ): Promise<string> {
      const record = await getLarkOfficeTransfer(
        prisma,
        scope,
        code,
        cipher,
        renew,
      );
      if (!record) return '当前会话没有可确认的办公转让。';
      const { transfer } = record;
      if (record.outcome === 'SUCCEEDED')
        return `文档所有权已转给发起人，Bot 保留完整访问权限。\n${transfer.url}`;
      const mayRenew =
        record.outcome === 'REJECTED' ||
        (!record.consumedAt && record.expiresAt <= new Date());
      const renewHint = `请恢复权限后，在原会话发送 /office-reconfirm ${code}，为这份文档重新申请确认。`;
      if (record.consumedAt && !mayRenew)
        return `文档已保留，请核对这份文档的所有权。\n${transfer.url}`;
      if (mayRenew && !renew)
        return `上一次确认已过期或被飞书拒绝。\n${renewHint}\n${transfer.url}`;
      if (renew && !mayRenew)
        return record.recovered
          ? `文档\n${transfer.url}\n接收人：本次请求的发起人。Bot 保留完整访问权限。\n请在原会话发送 /office-confirm ${transfer.code}，有效期至 ${record.expiresAt.toISOString()}。`
          : '原确认仍在有效期内，请使用原确认指令。';
      const request = requestFor({
        instruction: record.instruction,
        contextSource: record.policyHash ?? '',
        chatType: 'P2P',
      });
      if (
        request?.operation !== 'create' ||
        request.folderToken !== transfer.folderToken
      )
        return `原请求已退出试点，文档仍保留。\n${transfer.url}`;
      const owner =
        (await cli.verified(true)) &&
        (await ownerOf('bot', transfer.documentId, 'docx'));
      if (
        (owner !== configuration.botOpenId && owner !== scope.appId) ||
        !(await getFolderAccess(scope, transfer.folderToken))
      )
        return `本次权限校验未通过。请恢复权限后，只处理这份文档的所有权。\n${transfer.url}`;
      if (renew) {
        const newCode = randomBytes(32).toString('base64url');
        const renewed = await renewLarkOfficeTransfer(
          prisma,
          scope,
          record,
          newCode,
          code,
          cipher,
        );
        return renewed
          ? `文档\n${transfer.url}\n接收人：本次请求的发起人。Bot 保留完整访问权限。\n请在原会话发送 /office-confirm ${newCode}，30 分钟内有效。`
          : `确认状态已变化，请核对该文档。\n${transfer.url}`;
      }
      if (!(await claimLarkOfficeTransfer(prisma, scope, record.id, transfer)))
        return `转让请求已处理或确认已失效，请核对此文档。\n${transfer.url}`;
      const result = await bot(
        'drive',
        'permission.members',
        'transfer_owner',
        '--params=' +
          JSON.stringify({
            token: transfer.documentId,
            type: 'docx',
            ...officeTransferOptions,
          }),
        '--data=' +
          JSON.stringify({
            member_id: transfer.recipient,
            member_type: 'openid',
          }),
        '--yes',
      );
      const ownerAfter =
        result.status === 'ok'
          ? await ownerOf('bot', transfer.documentId, 'docx')
          : undefined;
      const state =
        ownerAfter === transfer.recipient
          ? 'SUCCEEDED'
          : result.status === 'denied'
            ? 'REJECTED'
            : 'UNKNOWN';
      await finishLarkOfficeTransfer(prisma, scope, record.id, state);
      return state === 'SUCCEEDED'
        ? `文档所有权已转给发起人，Bot 保留完整访问权限。\n${transfer.url}`
        : state === 'REJECTED'
          ? `文档已保留，飞书拒绝了转让。\n${renewHint}\n${transfer.url}`
          : `文档已保留，所有权转让结果待核对。\n${transfer.url}`;
    },
    async authorize(scope: TransferScope) {
      const retained = await getRetainedLarkOAuthScopes(prisma, {
        ...scope,
        expectedOpenId: scope.senderOpenId,
      });
      const scopes = [
        ...new Set([...oauthScopes, ...retained, 'offline_access']),
      ];
      const state = await createLarkOAuthState(prisma, {
        ...scope,
        expectedOpenId: scope.senderOpenId,
        scopes,
      });
      return oauth.authorizationUrl(state, scopes);
    },
  };
}
