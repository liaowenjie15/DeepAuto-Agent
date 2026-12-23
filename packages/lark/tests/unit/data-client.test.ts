import { expect, mock, test } from 'bun:test';
import {
  createLarkDataClient,
  LarkDataHttpError,
  LarkDataRejectedError,
  requestForLarkDataOperation,
  resolvedBaseTableId,
  resolvedWikiDocxDocumentId,
} from '../../src/data-client';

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
