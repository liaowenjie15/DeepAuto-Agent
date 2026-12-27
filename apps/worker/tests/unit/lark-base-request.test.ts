import { expect, test } from 'bun:test';
import {
  baseIntent,
  baseRequestTarget,
  deferredBaseWrite,
  isBaseDraftFollowup,
  parseFeedbackBaseLink,
  parseLarkBaseFieldRequest,
  safeBaseModelData,
} from '../../src/lark-base-request';

const table = 'https://workspace.feishu.cn/base/base12345?table=tbl123456';
const task = `${table}&record=rec123456`;
const share = 'https://workspace.feishu.cn/record/share12345';

test('反馈按记录去重，富文本重复链接和视图切换不重复定位', () => {
  const target = {
    appToken: 'base12345',
    tableId: 'tbl123456',
    recordId: 'rec123456',
  };
  expect(
    parseFeedbackBaseLink(`查看（${task}），${task}&view=vew54321。`),
  ).toMatchObject({ target });
  expect(parseFeedbackBaseLink(`${share} ${share}?from=copy ${task}`)).toEqual({
    target,
    shareToken: 'share12345',
  });
  expect(parseFeedbackBaseLink(`${task} ${table}&record=rec987654`)).toBe(
    'ambiguous',
  );
  expect(
    parseFeedbackBaseLink(`${task} ${task.replace('tbl123456', 'tbl987654')}`),
  ).toBe('ambiguous');
  expect(
    parseFeedbackBaseLink(`${task} ${task.replace('base12345', 'base98765')}`),
  ).toBe('ambiguous');
  expect(parseFeedbackBaseLink(`${share} ${share}2`)).toBe('ambiguous');
  expect(
    parseFeedbackBaseLink('https://github.com/base/tools/actions/runs/7'),
  ).toBeUndefined();
  expect(parseFeedbackBaseLink('多维表格导入失败')).toBeUndefined();
  expect(
    parseFeedbackBaseLink('https://example.test/record/123'),
  ).toBeUndefined();
  expect(
    parseFeedbackBaseLink(`https://example.test/?next=${task}`),
  ).toBeUndefined();
  expect(
    baseRequestTarget(`${task} ${table}&record=rec987654`).target?.tableId,
  ).toBe('tbl123456');
});

test.each([
  table,
  `${table}&view=vew123456`,
  'https://workspace.feishu.cn/base/base12345',
  'https://workspace.feishu.cn/share/base/view/share12345',
  'https://workspace.feishu.cn/record/',
  `${share}?record=rec123456`,
  `${task}&record=rec123456`,
  `${task}&table=tbl987654`,
  task.replace('rec123456', 'tbl123456'),
  task.replace('tbl123456', 'rec123456'),
  task.replace('https:', 'http:'),
  task.replace('https://', ''),
  task.replace('https:', 'ftp:'),
  task.replace('workspace.feishu.cn', 'example.test'),
  task.replace('workspace.', 'user@workspace.'),
  task.replace('feishu.cn', 'feishu.cn.invalid'),
  task.replace('feishu.cn', 'feishu.cn:9000'),
  task.replace('/base/', '/base/../base/'),
  task.replace('/base/', '/wiki/'),
  `${task}#record=rec987654`,
])('不把缺失、歧义或不可信的链接当作单条任务记录 %s', (value) => {
  expect(parseFeedbackBaseLink(value)).toBe('invalid');
});

test.each([
  '给这张表新增三个文本字段',
  '给这张表新增 2 个文本字段',
  '给这张表新增一个叫「备注」的非文本字段',
  '给这张表新增一个叫备注或验收备注的文本字段',
  '给这张表新增一个叫备注 验收备注的文本字段',
  '给这张表新增一个叫「备注」和「验收备注」的文本字段',
])('rejects requests without one explicitly named text field: %s', (instruction) => {
  const result = parseLarkBaseFieldRequest(instruction + ' ' + table);
  expect(result?.reply).toBeDefined();
  expect(result?.request).toBeUndefined();
});

test('preserves an unquoted name ending in 该表 and does not use a courtesy as a trailing target', () => {
  const addField = '新增一个叫「验收备注」的文本字段';
  expect(
    parseLarkBaseFieldRequest('给验收该表' + addField)?.request,
  ).toMatchObject({
    baseName: '验收该表',
  });
  expect(
    parseLarkBaseFieldRequest('给这张表' + addField + ' 谢谢')?.request,
  ).toBeUndefined();
  expect(
    parseLarkBaseFieldRequest('给这张表' + addField + ' 明天')?.request,
  ).toBeUndefined();
});

test('routes structure and whole-table analysis while retaining legacy record writes', () => {
  expect(
    baseIntent(
      '创建项目进度 Base，第一张表叫任务，带负责人、状态、截止日期字段',
    ),
  ).toBe('structure');
  expect(baseIntent(`在这个 Base 里新增一张风险表 ${table}`)).toBe('structure');
  expect(baseIntent(`给这张表加一个优先级字段 ${table}`)).toBe('structure');
  expect(baseIntent(`按状态统计任务数 ${table}`)).toBe('query');
  expect(baseIntent(`给这张表新增一条记录 ${table}`)).toBeUndefined();
  expect(baseIntent(`不要分析这张表 ${table}`)).toBeUndefined();
});

test('accepts a single named table and refuses conflicting or foreign targets', () => {
  expect(baseRequestTarget(`查看 ${table}。`).target).toMatchObject({
    appToken: 'base12345',
    tableId: 'tbl123456',
  });
  expect(baseRequestTarget(`${table}&table=tbl654321`).error).toBeDefined();
  expect(
    baseRequestTarget(`${table} https://workspace.feishu.cn/base/base54321`)
      .error,
  ).toBeDefined();
  expect(
    baseRequestTarget('https://example.com/base/base12345?table=tbl123456')
      .error,
  ).toBeDefined();
});

test('keeps confirmation and explicit postponement identifiable', () => {
  expect(isBaseDraftFollowup('确认 v2')).toBe(true);
  expect(isBaseDraftFollowup('高、中、低')).toBe(true);
  expect(deferredBaseWrite.test('新增字段，先不执行，只给出方案')).toBe(true);
  expect(deferredBaseWrite.test('新增字段，明确按此结构执行')).toBe(false);
});

test('rejects credential fields without converting the resource to a shortened prompt', () => {
  expect(safeBaseModelData({ fields: { 状态: '待办' } })).toBe(true);
  expect(safeBaseModelData({ fields: { password: 'fixture' } })).toBe(false);
  expect(safeBaseModelData({ fields: { accessToken: 'fixture' } })).toBe(false);
  expect(safeBaseModelData({ fields: { 备注: '密码：测试值' } })).toBe(false);
});
