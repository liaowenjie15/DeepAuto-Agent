import { expect, mock, test } from 'bun:test';
import {
  createLarkDataClient,
  LarkDataHttpError,
  LarkDataRejectedError,
  requestForLarkDataOperation,
  resolvedBaseTableId,
  resolvedWikiDocxDocumentId,
} from '../../src/data-client';

const target = {
  appToken: 'base12345',
  tableId: 'tbl123456',
  recordId: 'rec123456',
};
const shareMeta = {
  base_token: target.appToken,
  table_id: target.tableId,
  record_id: target.recordId,
  record_share_token: 'share12345',
};
const api = 'https://open.feishu.cn/open-apis';
function feedbackReader(...responses: unknown[]) {
  const replies = [
    { code: 0, tenant_access_token: 'bot-test', expire: 3600 },
    ...responses,
  ];
  const request = mock(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json(replies.shift()),
  );
  const { feedbackBase } = createLarkDataClient({
    appId: 'app-test',
    appSecret: 'secret-test',
    fetch: Object.assign(request, { preconnect: mock() }),
  });
  return { request, feedbackBase };
}

test('机器人只请求分享元数据和指定的单条记录，只返回超链接的实际地址', async () => {
  const link = 'https://github.com/owner/repo/actions/runs/7';
  const { request, feedbackBase } = feedbackReader(
    { code: 0, data: shareMeta },
    {
      code: 0,
      data: {
        record: {
          record_id: target.recordId,
          fields: {
            'GitHub Actions 链接': { link, text: '另一个显示地址' },
            备注: '合成内容',
          },
        },
      },
    },
  );
  expect(await feedbackBase.resolveShare('share12345')).toEqual(target);
  expect(await feedbackBase.getRecord(target)).toEqual({ actionsLink: link });
  const get = expect.objectContaining({
    method: 'GET',
    redirect: 'error',
    headers: { authorization: 'Bearer bot-test' },
  });
  expect(request.mock.calls).toEqual([
    [
      `${api}/auth/v3/tenant_access_token/internal`,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    ],
    [`${api}/base/v3/record_share/share12345/meta`, get],
    [
      `${api}/bitable/v1/apps/base12345/tables/tbl123456/records/rec123456`,
      get,
    ],
  ]);
});

test('缺少关联时不搜索其他字段，拒绝错绑、嵌套内容、仅有显示文字和缺少字段对象的响应', async () => {
  const link = 'https://github.com/owner/repo/actions/runs/7';
  const record = (fields: object, record_id = target.recordId) => ({
    code: 0,
    data: { record: { record_id, fields } },
  });
  const { feedbackBase } = feedbackReader(
    { code: 0, data: { ...shareMeta, record_share_token: 'share99999' } },
    { code: 0, data: { ...shareMeta, table_id: undefined } },
    record({ 'GitHub Actions 链接': `  ${link} ` }),
    record({ 运行链接: link }),
    record({ 'GitHub Actions 链接': ' ' }),
    record({ 'GitHub Actions 链接': [{ link }] }),
    record({ 'GitHub Actions 链接': { text: link } }),
    record({ 'GitHub Actions 链接': link }, 'rec654321'),
    { code: 0, data: { record: { record_id: target.recordId } } },
    { code: 91403, msg: '合成错误' },
  );
  expect(await feedbackBase.resolveShare('share12345')).toBeNull();
  expect(await feedbackBase.resolveShare('share12345')).toBeNull();
  const read = () => feedbackBase.getRecord(target);
  expect(await read()).toEqual({ actionsLink: link });
  expect(await read()).toEqual({ actionsLink: null });
  expect(await read()).toEqual({ actionsLink: null });
  expect(await read()).toBe('invalid');
  expect(await read()).toBe('invalid');
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
  await expect(read()).rejects.toBeInstanceOf(LarkDataRejectedError);
});

test('不允许将地址或相对路径拼入机器人读取请求', async () => {
  const { request, feedbackBase } = feedbackReader();
  await expect(
    feedbackBase.resolveShare('https://example.test/'),
  ).rejects.toThrow();
  await expect(
    feedbackBase.getRecord({ ...target, recordId: 'rec12345/../other' }),
  ).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

test('builds the read-only Wiki node resolution request', () => {
  expect(
    requestForLarkDataOperation({
      action: 'wiki.resolve',
      nodeToken: 'wiki12345',
    }),
  ).toEqual({
    path: '/wiki/v2/spaces/get_node?token=wiki12345',
    method: 'GET',
  });
});

test('builds a bounded Base record list request', () => {
  expect(
    requestForLarkDataOperation({
      action: 'base.list',
      appToken: 'base12345',
      tableId: 'tbl123456',
    }),
  ).toEqual({
    path: '/bitable/v1/apps/base12345/tables/tbl123456/records?page_size=20',
    method: 'GET',
  });
});

test('builds the Base table coordinate resolution request', () => {
  expect(
    requestForLarkDataOperation({
      action: 'base.resolve',
      appToken: 'base12345',
      tableId: 'tbl123456',
    }),
  ).toEqual({
    path: '/bitable/v1/apps/base12345/tables?page_size=100',
    method: 'GET',
  });
});

test('checks Base edit rights using only the supplied user access token', async () => {
  const request = mock(async (_url: string, _options: RequestInit) =>
    Response.json({ code: 0, data: { auth_result: false } }),
  );
  const client = createLarkDataClient({
    appId: 'app-test',
    appSecret: 'secret-test',
    fetch: request as unknown as typeof fetch,
  });
  expect(await client.canEditBase('base12345', 'user-access-token')).toBe(
    false,
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(
    'https://open.feishu.cn/open-apis/drive/v1/permissions/base12345/members/auth?type=bitable&action=edit',
    expect.objectContaining({
      method: 'GET',
      redirect: 'error',
      headers: { authorization: 'Bearer user-access-token' },
    }),
  );
});

test('已有原生资源每次用同一签发身份核权，未知或缺失的结果不放行', async () => {
  const checks: { type: string; granted: unknown }[] = [
    { type: 'bitable', granted: false },
    { type: 'docx', granted: true },
    { type: 'sheet', granted: 'unknown' },
  ];
  const accessToken = crypto.randomUUID();
  const request = mock(
    async (url: string | URL | Request, init?: RequestInit) => {
      const check = checks.shift();
      if (!check) throw new Error('Unexpected permission check');
      expect(String(url)).toBe(
        `${api}/drive/v1/permissions/resSample/members/auth?type=${check.type}&action=edit`,
      );
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      expect(
        new Headers(init?.headers).get('authorization') ===
          `Bearer ${accessToken}`,
      ).toBe(true);
      return Response.json({ code: 0, data: { auth_result: check.granted } });
    },
  );
  const client = createLarkDataClient({
    appId: 'synthetic',
    appSecret: crypto.randomUUID(),
    fetch: Object.assign(request, { preconnect: mock() }),
  });
  expect(await client.canEditNative('bitable', 'resSample', accessToken)).toBe(
    false,
  );
  expect(await client.canEditNative('docx', 'resSample', accessToken)).toBe(
    true,
  );
  await expect(
    client.canEditNative('sheet', 'resSample', accessToken),
  ).rejects.toThrow();
  await expect(
    client.canEditNative('sheet', '../invalid', accessToken),
  ).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(3);
});

test('matches the requested table in a Base with mixed block types', () => {
  expect(
    resolvedBaseTableId(
      {
        items: [
          { type: 'docx', block_id: 'document123' },
          { type: 'table', block_id: 'tbl123456' },
        ],
      },
      'tbl123456',
    ),
  ).toBe('tbl123456');
  expect(
    resolvedBaseTableId({ items: [{ table_id: 'tbl123456' }] }, 'tbl123456'),
  ).toBe('tbl123456');
});

test('retains only a rejected Lark response code for safe diagnostics', async () => {
  const client = createLarkDataClient({
    appId: 'app-test',
    appSecret: 'secret-test',
    fetch: (async () =>
      new Response(
        JSON.stringify({ code: 91403, msg: 'private provider text' }),
      )) as unknown as typeof fetch,
  });

  await expect(
    client.execute(
      { action: 'base.list', appToken: 'base12345', tableId: 'tbl123456' },
      { userAccessToken: 'user-access-token' },
    ),
  ).rejects.toEqual(expect.objectContaining({ larkCode: 91403 }));

  await expect(
    client.execute(
      { action: 'base.list', appToken: 'base12345', tableId: 'tbl123456' },
      { userAccessToken: 'user-access-token' },
    ),
  ).rejects.toBeInstanceOf(LarkDataRejectedError);
});

test('retains only an HTTP status when a Lark request fails before JSON parsing', async () => {
  const readBody = mock(async () => {
    throw new Error('The response body must not be read');
  });
  const client = createLarkDataClient({
    appId: 'app-test',
    appSecret: 'secret-test',
    fetch: (async () =>
      ({
        ok: false,
        status: 403,
        text: readBody,
      }) as unknown as Response) as unknown as typeof fetch,
  });

  await expect(
    client.execute(
      { action: 'base.list', appToken: 'base12345', tableId: 'tbl123456' },
      { userAccessToken: 'user-access-token' },
    ),
  ).rejects.toEqual(expect.objectContaining({ status: 403 }));

  await expect(
    client.execute(
      { action: 'base.list', appToken: 'base12345', tableId: 'tbl123456' },
      { userAccessToken: 'user-access-token' },
    ),
  ).rejects.toBeInstanceOf(LarkDataHttpError);
  expect(readBody).not.toHaveBeenCalled();
});

test('accepts only a Docx token from a Wiki node response', () => {
  expect(
    resolvedWikiDocxDocumentId({
      node: { obj_type: 'docx', obj_token: 'doc123456' },
    }),
  ).toBe('doc123456');
  expect(
    resolvedWikiDocxDocumentId({
      node: { obj_type: 'sheet', obj_token: 'sheet12345' },
    }),
  ).toBeUndefined();
  expect(
    resolvedWikiDocxDocumentId({ node: { obj_type: 'docx' } }),
  ).toBeUndefined();
});

test('accepts only the explicitly requested Base table block', () => {
  expect(
    resolvedBaseTableId(
      {
        items: [
          { block_id: 'tbl123456', type: 'table' },
          { block_id: 'tbl654321', type: 'table' },
        ],
      },
      'tbl123456',
    ),
  ).toBe('tbl123456');
  expect(
    resolvedBaseTableId(
      { items: [{ block_id: 'tbl123456', type: 'docx' }] },
      'tbl123456',
    ),
  ).toBeUndefined();
  expect(
    resolvedBaseTableId(
      { items: [{ block_id: 'tbl654321', type: 'table' }] },
      'tbl123456',
    ),
  ).toBeUndefined();
});
