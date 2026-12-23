import { expect, test } from 'bun:test';
import {
  baseStructure,
  requestForBaseOperation,
} from '../../src/base-operations';

test('uses the explicit first field, people mode, choices and date style for a new table', () => {
  const fields = [
    { name: '标题', type: 'text' },
    { name: '负责人', type: 'user', multiple: false },
    {
      name: '状态',
      type: 'select',
      multiple: false,
      options: [{ name: '处理中' }],
    },
    { name: '截止日期', type: 'datetime', style: { format: 'yyyy-MM-dd' } },
  ];
  const plan = baseStructure.parse({
    action: 'createBase',
    baseName: '项目进度',
    tableName: '任务',
    fields,
  });
  expect(
    requestForBaseOperation({ action: 'createBase', name: '项目进度' }),
  ).toEqual({
    method: 'POST',
    path: '/base/v3/bases',
    body: { name: '项目进度' },
  });
  expect(
    requestForBaseOperation({
      action: 'createTable',
      appToken: 'base12345',
      name: '任务',
      fields: plan.fields,
    }),
  ).toEqual({
    method: 'POST',
    path: '/base/v3/bases/base12345/tables',
    body: { name: '任务', fields },
  });
});

test('rejects duplicate fields and an unconfigured default select value', () => {
  expect(
    baseStructure.safeParse({
      action: 'createBaseFields',
      fields: [
        { name: '状态', type: 'text' },
        { name: '状态', type: 'number' },
      ],
    }).success,
  ).toBe(false);
  expect(
    baseStructure.safeParse({
      action: 'createBaseFields',
      fields: [
        {
          name: '状态',
          type: 'select',
          multiple: false,
          options: [{ name: '准备' }],
          default_value: ['处理中'],
        },
      ],
    }).success,
  ).toBe(false);
});

test('sends a table-bound cloud aggregation whose limit applies to groups', () => {
  const request = requestForBaseOperation({
    action: 'aggregate',
    appToken: 'base12345',
    tableId: 'tbl123456',
    query: {
      mode: 'aggregate',
      dimensions: ['状态'],
      measures: [{ field: '状态', aggregation: 'count_all' }],
      filters: null,
      sort: { measureIndex: 0, descending: true },
      top: 5,
    },
  });
  expect(request.path).toBe('/base/v3/bases/base12345/data/query');
  expect(request.body).toMatchObject({
    datasource: { type: 'table', table: { tableId: 'tbl123456' } },
    sort: [{ field_name: 'metric_0', order: 'desc' }],
    pagination: { limit: 5 },
  });
});
