import { z } from 'zod';

export const baseId = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
export const baseTableId = z.string().regex(/^tbl[A-Za-z0-9_-]{5,125}$/);
const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\r\n]+$/u);
const dateFormat = z.enum(['yyyy-MM-dd', 'yyyy-MM-dd HH:mm']);
const dateValue = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/);
const option = z.strictObject({ name });
const person = z.strictObject({
  id: z.string().regex(/^ou_[A-Za-z0-9_-]{5,125}$/),
});

export const baseField = z.discriminatedUnion('type', [
  z.strictObject({
    name,
    type: z.literal('text'),
    default_value: z.string().max(500).optional(),
  }),
  z.strictObject({
    name,
    type: z.literal('number'),
    default_value: z.number().optional(),
  }),
  z.strictObject({
    name,
    type: z.literal('datetime'),
    style: z.strictObject({ format: dateFormat }),
    default_value: dateValue.optional(),
  }),
  z.strictObject({
    name,
    type: z.literal('user'),
    multiple: z.boolean(),
    default_value: z.array(person).min(1).max(20).optional(),
  }),
  z.strictObject({
    name,
    type: z.literal('select'),
    multiple: z.boolean(),
    options: z.array(option).min(1).max(30),
    default_value: z.array(name).min(1).max(30).optional(),
  }),
  z.strictObject({ name, type: z.literal('checkbox') }),
]);

export type BaseField = z.infer<typeof baseField>;

const uniqueNames = (values: readonly { name: string }[]) =>
  new Set(values.map((item) => item.name.normalize('NFKC').toLowerCase()))
    .size === values.length;

export const baseFields = z
  .array(baseField)
  .min(1)
  .max(12)
  .refine(
    (fields) =>
      uniqueNames(fields) &&
      fields.every((field) => {
        if (field.type === 'select') {
          return (
            uniqueNames(field.options) &&
            (!field.default_value ||
              ((field.multiple || field.default_value.length === 1) &&
                new Set(field.default_value).size ===
                  field.default_value.length &&
                field.default_value.every((value) =>
                  field.options.some((entry) => entry.name === value),
                )))
          );
        }
        return (
          field.type !== 'user' ||
          field.multiple ||
          (field.default_value?.length ?? 0) <= 1
        );
      }),
    'Check duplicate fields, choices and default values.',
  );

const tableFields = baseFields.refine(
  (fields) => ['text', 'number', 'datetime'].includes(fields[0]?.type ?? ''),
  'First field must be an explicitly selected primary field of a supported type.',
);

export const baseStructure = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('createBase'),
    baseName: name,
    tableName: name,
    fields: tableFields,
  }),
  z.strictObject({
    action: z.literal('createBaseTable'),
    tableName: name,
    fields: tableFields,
  }),
  z.strictObject({ action: z.literal('createBaseFields'), fields: baseFields }),
]);
export type BaseStructure = z.infer<typeof baseStructure>;

const filterOperator = z.enum([
  'is',
  'isNot',
  'contains',
  'doesNotContain',
  'isEmpty',
  'isNotEmpty',
  'isGreater',
  'isGreaterEqual',
  'isLess',
  'isLessEqual',
]);
const condition = z.strictObject({
  field: name,
  operator: filterOperator,
  value: z.array(z.string().max(200)).max(15),
});
const filters = z.strictObject({
  conjunction: z.enum(['and', 'or']),
  conditions: z.array(condition).min(1).max(8),
});
const measure = z.strictObject({
  field: name,
  aggregation: z.enum(['count_all', 'count', 'sum']),
});

export const baseQuery = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('records'),
    fields: z.array(name).min(1).max(12),
    filters: filters.nullable(),
    sort: z
      .strictObject({
        field: name,
        descending: z.boolean(),
      })
      .nullable(),
    limit: z.number().int().min(1).max(50),
  }),
  z.strictObject({
    mode: z.literal('aggregate'),
    dimensions: z.array(name).max(3),
    measures: z.array(measure).min(1).max(5),
    filters: filters.nullable(),
    sort: z
      .strictObject({
        measureIndex: z.number().int().min(0).max(4),
        descending: z.boolean(),
      })
      .nullable(),
    top: z.number().int().min(1).max(50).nullable(),
  }),
]);
export type BaseQuery = z.infer<typeof baseQuery>;

type BaseAddress = { appToken: string };
type TableAddress = BaseAddress & { tableId: string };
export type BaseOperation =
  | { action: 'createBase'; name: string }
  | (BaseAddress & { action: 'listTables'; offset: number })
  | (BaseAddress & { action: 'createTable'; name: string; fields: BaseField[] })
  | (TableAddress & { action: 'listFields'; offset: number })
  | (TableAddress & { action: 'createField'; field: BaseField })
  | (TableAddress & {
      action: 'aggregate';
      query: Extract<BaseQuery, { mode: 'aggregate' }>;
    })
  | (TableAddress & {
      action: 'searchRecords';
      query: Extract<BaseQuery, { mode: 'records' }>;
    });

export const baseOperationScope: Record<BaseOperation['action'], string> = {
  createBase: 'base:app:create',
  listTables: 'base:table:read',
  createTable: 'base:table:create',
  listFields: 'base:field:read',
  createField: 'base:field:create',
  aggregate: 'base:table:read',
  searchRecords: 'bitable:app:readonly',
};

function apiFilter(value: BaseQuery['filters']) {
  if (!value) return undefined;
  return {
    conjunction: value.conjunction,
    conditions: value.conditions.map(({ field, operator, value: values }) => ({
      field_name: field,
      operator,
      value: values,
    })),
  };
}

export function requestForBaseOperation(operation: BaseOperation): {
  path: string;
  method: 'GET' | 'POST';
  body?: unknown;
} {
  if (operation.action === 'createBase') {
    return {
      path: '/base/v3/bases',
      method: 'POST',
      body: { name: name.parse(operation.name) },
    };
  }
  const app = baseId.parse(operation.appToken);
  const base = `/base/v3/bases/${app}`;
  if (operation.action === 'listTables') {
    return {
      path: `${base}/tables?limit=100&offset=${operation.offset}`,
      method: 'GET',
    };
  }
  if (operation.action === 'createTable') {
    return {
      path: `${base}/tables`,
      method: 'POST',
      body: {
        name: name.parse(operation.name),
        fields: tableFields.parse(operation.fields),
      },
    };
  }
  const table = baseTableId.parse(operation.tableId);
  const tablePath = `${base}/tables/${table}`;
  if (operation.action === 'listFields') {
    return {
      path: `${tablePath}/fields?limit=100&offset=${operation.offset}`,
      method: 'GET',
    };
  }
  if (operation.action === 'createField') {
    return {
      path: `${tablePath}/fields`,
      method: 'POST',
      body: baseField.parse(operation.field),
    };
  }
  const { query } = operation;
  if (operation.action === 'searchRecords' && query.mode === 'records') {
    return {
      path: `/bitable/v1/apps/${app}/tables/${table}/records/search?page_size=${query.limit}`,
      method: 'POST',
      body: {
        field_names: query.fields,
        filter: apiFilter(query.filters),
        sort: query.sort
          ? [{ field_name: query.sort.field, desc: query.sort.descending }]
          : undefined,
      },
    };
  }
  if (query.mode !== 'aggregate')
    throw new Error('Invalid aggregation request');
  const filter = apiFilter(query.filters);
  return {
    path: `${base}/data/query`,
    method: 'POST',
    body: {
      datasource: { type: 'table', table: { tableId: table } },
      dimensions: query.dimensions.map((field, index) => ({
        field_name: field,
        alias: `group_${index}`,
      })),
      measures: query.measures.map(({ field, aggregation }, index) => ({
        field_name: field,
        aggregation,
        alias: `metric_${index}`,
      })),
      filters: filter && { type: 1, ...filter },
      sort: query.sort
        ? [
            {
              field_name: `metric_${query.sort.measureIndex}`,
              order: query.sort.descending ? 'desc' : 'asc',
            },
          ]
        : undefined,
      pagination: { limit: query.top ?? 201 },
      shaper: { format: 'flat' },
    },
  };
}
