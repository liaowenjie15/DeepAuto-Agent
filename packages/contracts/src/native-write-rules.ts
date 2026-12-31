import { createHash } from 'node:crypto';

// 固定版本 CLI 的受信参数边界，供控制面和 Runner 共用。声明可证明的目标，不向模型提供业务工具菜单。
type Rule = readonly [
  location: string | readonly string[],
  required: readonly string[],
  optional: readonly string[],
  description: string,
  risk?: 'high-risk-write',
];
const highRisk = 'high-risk-write';
const base = ['base-token', 'table-id'];
const field = [...base, 'field-id'];
export const nativeWriteRules: ReadonlyMap<string, Rule> = new Map<
  string,
  Rule
>([
  [
    'base +base-create',
    [
      'folder-token',
      ['name'],
      ['table-name', 'fields', 'time-zone'],
      '创建多维表格',
    ],
  ],
  ['base +table-create', ['base-token', ['name', 'fields'], [], '创建数据表']],
  ['base +field-create', [base, ['json'], [], '新增字段']],
  [
    'base +field-update',
    [
      field,
      ['json'],
      [],
      '完整替换字段定义，类型或选项变化可能导致整列数据丢失',
      highRisk,
    ],
  ],
  [
    'base +field-delete',
    [field, [], [], '删除字段及整列数据，可能无法恢复', highRisk],
  ],
  ['base +record-upsert', [base, ['json'], ['record-id'], '新增或更新记录']],
  ['base +record-batch-create', [base, ['json'], [], '批量新增记录']],
  ['base +record-batch-update', [base, ['json'], [], '批量修改记录']],
  [
    'base +form-submit',
    [
      'share-token',
      ['json'],
      [],
      '提交表单，接收方将收到本次填写内容',
      highRisk,
    ],
  ],
  [
    'docs +create',
    ['parent-token', ['content'], ['title', 'doc-format'], '创建文档'],
  ],
  [
    'docs +update',
    ['doc', ['command', 'content'], ['doc-format', 'revision-id'], '修改文档'],
  ],
  [
    'sheets +workbook-create',
    ['folder-token', ['title'], ['values'], '创建电子表格'],
  ],
  [
    'sheets +cells-set',
    [
      ['spreadsheet-token', 'sheet-id', 'range'],
      ['cells'],
      ['allow-overwrite'],
      '写入指定单元格',
    ],
  ],
]);

// 只对官方权限端点支持的已有资源预检 edit。目录和表单由精确范围及飞书执行时鉴权约束。
const targets = new Map<
  string,
  readonly [string, 'bitable' | 'docx' | 'sheet' | null]
>([
  ['folder-token', ['folder', null]],
  ['parent-token', ['folder', null]],
  ['share-token', ['form', null]],
  ['base-token', ['base', 'bitable']],
  ['doc', ['docs', 'docx']],
  ['spreadsheet-token', ['sheets', 'sheet']],
]);
export function nativeWriteResource(command: string, id: string) {
  const rule = nativeWriteRules.get(command);
  if (!rule || !/^[A-Za-z0-9_-]{8,128}$/.test(id))
    throw new Error('INVALID_NATIVE_RESOURCE');
  const location = typeof rule[0] === 'string' ? rule[0] : rule[0][0];
  const target = location && targets.get(location);
  if (!target) throw new Error('UNKNOWN_NATIVE_RESOURCE');
  const [type, permission] = target;
  return {
    resourceHash: createHash('sha256')
      .update(JSON.stringify([type, id]))
      .digest('hex'),
    permission,
  };
}
