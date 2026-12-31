import { z } from 'zod';
import {
  type BaseOperation,
  baseId,
  baseTableId,
  requestForBaseOperation,
} from './base-operations';

const apiResponse = z.object({
  code: z.number(),
  data: z.unknown().optional(),
});
const tenantTokenResponse = z.object({
  code: z.literal(0),
  tenant_access_token: z.string().min(1),
  expire: z.number().positive(),
});
const tokenPart = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
const fieldValues = z.record(z.string().min(1).max(128), z.unknown());

export const feedbackBaseTarget = z.strictObject({
  appToken: baseId,
  tableId: baseTableId,
  recordId: z.string().regex(/^rec[A-Za-z0-9_-]{5,125}$/),
});
export type FeedbackBaseTarget = z.infer<typeof feedbackBaseTarget>;
const recordShareMeta = z.object({
  record_share_token: baseId.optional(),
  base_token: baseId,
  table_id: baseTableId,
  record_id: feedbackBaseTarget.shape.recordId,
});
const feedbackRecord = z.object({
  record: z.object({
    record_id: feedbackBaseTarget.shape.recordId,
    fields: z.object({ 'GitHub Actions 链接': z.unknown().optional() }),
  }),
});
const actionsField = z.union([
  z.string(),
  z
    .strictObject({
      link: z.string().trim().min(1),
      text: z.string().optional(),
    })
    .transform(({ link }) => link),
]);

export class LarkDataRejectedError extends Error {
  readonly larkCode: number;

  constructor(larkCode: number) {
    super('Lark data operation was rejected');
    this.name = 'LarkDataRejected';
    this.larkCode = larkCode;
  }
}

export class LarkDataHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super('Lark data request failed');
    this.name = 'LarkDataHttp';
    this.status = status;
  }
}

export type LarkDataOperation =
  | { action: 'doc.read'; documentId: string }
  | { action: 'doc.append'; documentId: string; text: string }
  | { action: 'wiki.resolve'; nodeToken: string }
  | {
      action: 'base.resolve';
      appToken: string;
      tableId: string;
      pageToken?: string;
    }
  | { action: 'base.list'; appToken: string; tableId: string }
  | {
      action: 'base.create';
      appToken: string;
      tableId: string;
      fields: Record<string, unknown>;
    }
  | {
      action: 'base.update';
      appToken: string;
      tableId: string;
      recordId: string;
      fields: Record<string, unknown>;
    }
  | {
      action: 'base.delete';
      appToken: string;
      tableId: string;
      recordId: string;
    };

export const larkDataScope: Record<LarkDataOperation['action'], string> = {
  'doc.read': 'docx:document:readonly',
  'doc.append': 'docx:document:write_only',
  'wiki.resolve': 'wiki:wiki:readonly',
  'base.resolve': 'bitable:app:readonly',
  'base.list': 'bitable:app:readonly',
  'base.create': 'base:record:create',
  'base.update': 'base:record:update',
  'base.delete': 'base:record:delete',
};

export function larkDataTarget(operation: LarkDataOperation): string {
  if ('documentId' in operation) return operation.documentId;
  if ('nodeToken' in operation) return operation.nodeToken;
  return `${operation.appToken}/${operation.tableId}${'recordId' in operation ? `/${operation.recordId}` : ''}`;
}

export function requestForLarkDataOperation(operation: LarkDataOperation): {
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
} {
  if ('nodeToken' in operation) {
    const nodeToken = tokenPart.parse(operation.nodeToken);
    return {
      path: `/wiki/v2/spaces/get_node?token=${encodeURIComponent(nodeToken)}`,
      method: 'GET',
    };
  }
  if ('documentId' in operation) {
    const id = tokenPart.parse(operation.documentId);
    if (operation.action === 'doc.read') {
      return { path: `/docx/v1/documents/${id}/raw_content`, method: 'GET' };
    }
    const content = z.string().trim().min(1).max(10_000).parse(operation.text);
    return {
      path: `/docx/v1/documents/${id}/blocks/${id}/children`,
      method: 'POST',
      body: {
        children: [
          { block_type: 2, text: { elements: [{ text_run: { content } }] } },
        ],
      },
    };
  }
  const app = tokenPart.parse(operation.appToken);
  const table = tokenPart.parse(operation.tableId);
  if (operation.action === 'base.resolve') {
    const params = new URLSearchParams({ page_size: '100' });
    if (operation.pageToken) params.set('page_token', operation.pageToken);
    return {
      path: `/bitable/v1/apps/${app}/tables?${params}`,
      method: 'GET',
    };
  }
  if (operation.action === 'base.list') {
    return {
      path: `/bitable/v1/apps/${app}/tables/${table}/records?page_size=20`,
      method: 'GET',
    };
  }
  const basePath = `/bitable/v1/apps/${app}/tables/${table}/records`;
  if (operation.action === 'base.create') {
    const fields = fieldValues.parse(operation.fields);
    if (JSON.stringify(fields).length > 20_000)
      throw new Error('Lark record is too large');
    return { path: basePath, method: 'POST', body: { fields } };
  }
  const record = tokenPart.parse(operation.recordId);
  if (operation.action === 'base.delete') {
    return { path: `${basePath}/${record}`, method: 'DELETE' };
  }
  const fields = fieldValues.parse(operation.fields);
  if (JSON.stringify(fields).length > 20_000)
    throw new Error('Lark record is too large');
  return {
    path: `${basePath}/${record}`,
    method: 'PUT',
    body: { fields },
  };
}

const wikiDocxResolution = z.object({
  node: z.object({
    obj_type: z.literal('docx'),
    obj_token: tokenPart,
  }),
});
const baseTableBlockList = z.object({
  items: z.array(
    z.object({
      table_id: z.unknown().optional(),
      block_id: z.unknown().optional(),
      type: z.string().optional(),
    }),
  ),
});

export function resolvedWikiDocxDocumentId(
  result: unknown,
): string | undefined {
  const parsed = wikiDocxResolution.safeParse(result);
  return parsed.success ? parsed.data.node.obj_token : undefined;
}

export function resolvedBaseTableId(
  result: unknown,
  requestedTableId: string,
): string | undefined {
  const tableId = tokenPart.safeParse(requestedTableId);
  const parsed = baseTableBlockList.safeParse(result);
  if (!tableId.success || !parsed.success) return undefined;
  return parsed.data.items.some(
    (block) =>
      block.table_id === tableId.data ||
      (block.type === 'table' && block.block_id === tableId.data),
  )
    ? tableId.data
    : undefined;
}

export function createLarkDataClient(configuration: {
  appId: string;
  appSecret: string;
  fetch?: typeof fetch;
}) {
  const request = configuration.fetch ?? fetch;
  let botToken: { value: string; expiresAt: number } | undefined;

  async function botAccessToken(): Promise<string> {
    if (botToken && botToken.expiresAt > Date.now() + 60_000) {
      return botToken.value;
    }
    const response = await request(
      'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
      {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          app_id: configuration.appId,
          app_secret: configuration.appSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new Error('Lark bot authorization failed');
    const parsed = tenantTokenResponse.safeParse(await response.json());
    if (!parsed.success) throw new Error('Lark bot authorization failed');
    botToken = {
      value: parsed.data.tenant_access_token,
      expiresAt: Date.now() + parsed.data.expire * 1_000,
    };
    return botToken.value;
  }

  async function executeRequest(
    { path, method, body }: ReturnType<typeof requestForLarkDataOperation>,
    token: string,
  ): Promise<unknown> {
    const response = await request(`https://open.feishu.cn/open-apis${path}`, {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new LarkDataHttpError(response.status);
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > 100_000)
      throw new Error('Lark data response is too large');
    const parsed = apiResponse.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error('Lark data operation was rejected');
    if (parsed.data.code !== 0)
      throw new LarkDataRejectedError(parsed.data.code);
    return parsed.data.data ?? null;
  }

  async function canEditNative(
    type: 'bitable' | 'docx' | 'sheet',
    resourceId: string,
    accessToken: string,
  ): Promise<boolean> {
    const token = tokenPart.parse(resourceId);
    const data = await executeRequest(
      {
        path: `/drive/v1/permissions/${token}/members/auth?type=${type}&action=edit`,
        method: 'GET',
      },
      accessToken,
    );
    return z.object({ auth_result: z.boolean() }).parse(data).auth_result;
  }

  return {
    // 仅由受信 Runner 的身份签发与独立回执路径使用，不注册到模型工具。
    botAccessToken,
    canEditNative,
    // 反馈调查只向 Worker 提供单条定位和关联线索，不进入普通聊天的通用数据工具。
    feedbackBase: {
      async resolveShare(
        shareToken: string,
      ): Promise<FeedbackBaseTarget | null> {
        const token = baseId.parse(shareToken);
        const meta = recordShareMeta.safeParse(
          await executeRequest(
            { path: `/base/v3/record_share/${token}/meta`, method: 'GET' },
            await botAccessToken(),
          ),
        );
        if (
          !meta.success ||
          (meta.data.record_share_token !== undefined &&
            meta.data.record_share_token !== token)
        )
          return null;
        return {
          appToken: meta.data.base_token,
          tableId: meta.data.table_id,
          recordId: meta.data.record_id,
        };
      },
      async getRecord(target: FeedbackBaseTarget) {
        const { appToken, tableId, recordId } =
          feedbackBaseTarget.parse(target);
        const result = feedbackRecord.safeParse(
          await executeRequest(
            {
              path: `/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`,
              method: 'GET',
            },
            await botAccessToken(),
          ),
        );
        if (!result.success || result.data.record.record_id !== recordId)
          return null;
        const value = result.data.record.fields['GitHub Actions 链接'];
        if (value === undefined || value === null) return { actionsLink: null };
        const field = actionsField.safeParse(value);
        if (!field.success) return 'invalid' as const;
        return { actionsLink: field.data.trim() || null };
      },
    },
    async canEditBase(
      appToken: string,
      userAccessToken: string,
    ): Promise<boolean> {
      return canEditNative('bitable', appToken, userAccessToken);
    },
    async execute(
      operation: LarkDataOperation,
      identity: 'bot' | { userAccessToken: string },
    ): Promise<unknown> {
      const request = requestForLarkDataOperation(operation);
      const token =
        identity === 'bot' ? await botAccessToken() : identity.userAccessToken;
      return executeRequest(request, token);
    },
    executeBase(operation: BaseOperation, userAccessToken: string) {
      return executeRequest(
        requestForBaseOperation(operation),
        userAccessToken,
      );
    },
  };
}
