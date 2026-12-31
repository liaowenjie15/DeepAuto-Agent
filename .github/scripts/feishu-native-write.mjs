// 仅由受信 Runner 引入。按固定版本命令的目标和副作用约束校验展开后的参数。
// 此处不读取用户消息，不在分诊器或模型工具表中注册业务能力。
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  nativeWriteRules as commands,
  nativeWriteResource,
} from '../../packages/contracts/src/native-write-rules.ts';
import { invokeLark, localCommand } from './feishu-native-cli.mjs';

const hash = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const resource = /^[A-Za-z0-9_-]{6,128}$/;
const jsonFlags = new Set(['fields', 'json', 'cells', 'values']);
const highRisk = 'high-risk-write';
function requireValue(condition, reason) {
  if (!condition) throw new Error(reason);
}
function canonical(value, depth = 0) {
  requireValue(depth < 32, 'JSON is nested too deeply.');
  if (Array.isArray(value)) return value.map((x) => canonical(x, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k], depth + 1)]),
    );
  }
  if (typeof value === 'number')
    requireValue(
      Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value)),
      'Use an exact JSON value.',
    );
  return value;
}
const record = (v) =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length > 0;
const string = (v) => typeof v === 'string' && v.trim().length > 0;
const plainValue = (value) =>
  typeof value === 'string'
    ? !value.trimStart().startsWith('=')
    : typeof value === 'number' || typeof value === 'boolean';

// CLI 接受左上角锚点。先展开真实矩形，再绑定目标、展示影响和执行，避免可见范围小于实际写入范围。
function normalizeSheet(flags) {
  const cells = flags.cells;
  requireValue(
    Array.isArray(cells) &&
      cells.length > 0 &&
      cells.every(
        (row) =>
          Array.isArray(row) &&
          row.length > 0 &&
          row.length === cells[0].length &&
          row.every(
            (cell) =>
              record(cell) &&
              Object.keys(cell).length === 1 &&
              plainValue(cell.value),
          ),
      ),
    'Use a rectangular --cells array of plain {"value": ...} objects without formulas.',
  );
  const [start, bound] = flags.range.split(':');
  const letters = start.match(/^[A-Z]+/)[0];
  const number = [...letters].reduce(
    (v, c) => v * 26 + c.charCodeAt(0) - 64,
    0,
  );
  let column = number + cells[0].length - 1;
  let end = '';
  while (column > 0) {
    column--;
    end = String.fromCharCode(65 + (column % 26)) + end;
    column = Math.floor(column / 26);
  }
  const row = Number(start.slice(letters.length)) + cells.length - 1;
  requireValue(
    end.length <= 3 && row <= 9999999,
    'Cell range exceeds the supported coordinates.',
  );
  end += row;
  requireValue(
    !bound || bound === end,
    'Specify a range matching the cell matrix.',
  );
  flags.range = start === end ? start : `${start}:${end}`;
  // 1.0.98 默认允许覆盖。普通写入主动禁用，只有显式覆盖才进入高风险确认。
  flags['allow-overwrite'] ??= false;
}

function children(name, flags) {
  const json = flags.json;
  if (name === 'base +record-batch-create') {
    requireValue(
      record(json) &&
        Object.keys(json).length === 1 &&
        Array.isArray(json.create_records) &&
        json.create_records.every(record),
      'Expected create_records with one object per row.',
    );
    return json.create_records;
  }
  if (name === 'base +record-batch-update') {
    requireValue(
      record(json) &&
        Object.keys(json).length === 1 &&
        record(json.update_records) &&
        Object.entries(json.update_records).every(
          ([id, row]) => /^rec[\w-]+$/.test(id) && record(row),
        ),
      'Expected update_records keyed by record ID.',
    );
    return Object.entries(json.update_records);
  }
  if (name === 'base +form-submit') {
    requireValue(
      record(json) && Object.keys(json).length === 1 && record(json.fields),
      'Expected fields only. File uploads are not in scope.',
    );
  }
  if (name === 'base +record-upsert')
    requireValue(record(json), 'Expected a field map.');
  if (name === 'base +base-create')
    requireValue(
      Boolean(flags.fields) === Boolean(flags['table-name']),
      'Provide table-name and fields together.',
    );
  if (
    flags.fields ||
    name === 'base +field-create' ||
    name === 'base +field-update'
  ) {
    const fields = flags.fields ?? (Array.isArray(json) ? json : [json]);
    requireValue(
      (name !== 'base +field-update' || record(json)) &&
        Array.isArray(fields) &&
        fields.every((f) => record(f) && string(f.name) && string(f.type)),
      'Each field needs a name and a type.',
    );
    return fields;
  }
  if (flags.cells) return flags.cells;
  if (flags.values) {
    const values = flags.values;
    requireValue(
      Array.isArray(values) &&
        values.every(
          (row) =>
            Array.isArray(row) &&
            row.length > 0 &&
            row.length === values[0].length &&
            row.every((v) => v === null || plainValue(v)),
        ),
      'Expected a rectangular matrix of plain cell values.',
    );
    return values;
  }
  return [flags];
}

// 结果未知后，只有能证明仍在同一目标内的本人查询可以继续。无法定位时交接。
function reconciliation(command, flags) {
  const base = { 'base-token': flags['base-token'] };
  const table = { ...base, 'table-id': flags['table-id'] };
  const record = flags['record-id'];
  switch (command) {
    case 'base +base-create':
    case 'sheets +workbook-create':
    case 'docs +create':
      return [
        'drive files list',
        { 'folder-token': flags['folder-token'] ?? flags['parent-token'] },
      ];
    case 'base +table-create':
      return ['base +table-list', base];
    case 'base +field-create':
      return ['base +field-list', table];
    case 'base +field-update':
    case 'base +field-delete':
      return ['base +field-get', { ...table, 'field-id': flags['field-id'] }];
    case 'base +record-upsert':
      return record
        ? ['base +record-get', { ...table, 'record-id': [record] }]
        : ['base +record-list', table];
    case 'base +record-batch-create':
      return ['base +record-list', table];
    case 'base +record-batch-update':
      return [
        'base +record-get',
        { ...table, 'record-id': Object.keys(flags.json.update_records) },
      ];
    case 'docs +update':
      return ['docs +fetch', { doc: flags.doc }];
    case 'sheets +cells-set':
      return [
        'sheets +cells-get',
        {
          'spreadsheet-token': flags['spreadsheet-token'],
          'sheet-id': flags['sheet-id'],
          range: flags.range,
        },
      ];
    default:
      return null;
  }
}

function sameTarget(scope, { command, args, identity }) {
  if (!scope || identity !== 'user' || command.join(' ') !== scope[0])
    return false;
  const required = scope[1];
  const seen = new Set();
  for (let i = command.length; i < args.length; i++) {
    const match = /^--([a-z-]+)(?:=(.+))?$/.exec(args[i]);
    if (!match) return false;
    const key = match[1];
    const value = match[2] ?? args[++i];
    if (!value) return false;
    // +record-get 允许重复 --record-id。逐项限制在原批次内，其他定位参数仍须唯一。
    if (key === 'record-id' && Array.isArray(required[key])) {
      if (!required[key].includes(value) || seen.has(`record:${value}`))
        return false;
      seen.add(`record:${value}`);
      seen.add(key);
      continue;
    }
    if (seen.has(key)) return false;
    seen.add(key);
    if (key === 'format' && value === 'json') continue;
    if (['limit', 'page-size'].includes(key) && /^[1-9]\d{0,2}$/.test(value))
      continue;
    if (!Object.hasOwn(required, key) || required[key] !== value) return false;
  }
  return Object.keys(required).every((key) => seen.has(key));
}

function describeImpact(command, flags) {
  // 管理员标签指向整个资源。只从已验证的子目标取脱敏尾号，群卡不显示用户填写的字段名或原文。
  const location = [
    ['table-id', '数据表'],
    ['field-id', '字段'],
    ['record-id', '记录'],
    ['sheet-id', '工作表'],
  ]
    .flatMap(([key, label]) =>
      flags[key]?.length > 4 ? [`${label} …${flags[key].slice(-4)}`] : [],
    )
    .join('，');
  const target = location ? `${location}。` : '';
  if (command === 'base +field-update') {
    const options = flags.json.options;
    return (
      `${target}替换 1 个字段的完整配置` +
      (Array.isArray(options) ? `，更新后共 ${options.length} 个选项` : '') +
      '。被移除的选项及原列数据可能无法恢复。'
    );
  }
  if (command === 'base +form-submit')
    return `将提交 ${Object.keys(flags.json.fields).length} 个表单字段。`;
  if (flags.content) return `将写入 ${[...flags.content].length} 个字符。`;
  if (flags.cells)
    return `${target}范围 ${flags.range}，共 ${flags.cells.length} 行 ${flags.cells[0].length} 列。`;
  return target;
}

export function writeRequest(args, occurrence = 1) {
  requireValue(
    Array.isArray(args) &&
      args.length >= 2 &&
      args.length <= 100 &&
      args.every(
        (a) =>
          typeof a === 'string' &&
          !a.includes('\0') &&
          Buffer.byteLength(a) <= 65536,
      ) &&
      Buffer.byteLength(JSON.stringify(args)) <= 128 * 1024 &&
      !localCommand(args),
    'Use a typed CLI command with bounded arguments.',
  );
  const command = args.slice(0, 2).join(' ');
  const rule = commands.get(command);
  requireValue(rule, 'This command has no verified write scope.');
  const [location, required, optional, description, risk = 'write'] = rule;
  const targets = Array.isArray(location) ? location : [location];
  const flags = Object.create(null);
  const allow = new Set(['as', 'format', ...targets, ...required, ...optional]);
  if (risk === highRisk) allow.add('yes');
  const options = new Set(['yes', 'allow-overwrite']);
  for (let i = 2; i < args.length; i++) {
    const flag = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/s.exec(args[i]);
    requireValue(
      flag && allow.has(flag[1]) && !Object.hasOwn(flags, flag[1]),
      'Unsupported, repeated or positional argument. Check the command help.',
    );
    const key = flag[1];
    if (options.has(key)) {
      requireValue(
        flag[2] === undefined ||
          flag[2] === 'true' ||
          (key === 'allow-overwrite' && flag[2] === 'false'),
        'Only an explicit boolean flag is supported.',
      );
      flags[key] = flag[2] !== 'false';
      continue;
    }
    const value = flag[2] ?? args[++i];
    requireValue(
      string(value) &&
        !value.startsWith('@') &&
        !value.startsWith('--') &&
        value !== '-',
      'Missing or unresolved argument. Supply bounded inline input.',
    );
    if (jsonFlags.has(key)) {
      let decoded;
      try {
        decoded = JSON.parse(value);
      } catch {
        throw new Error('Invalid JSON input.');
      }
      requireValue(
        record(decoded) || Array.isArray(decoded),
        'Expected an object or array.',
      );
      flags[key] = canonical(decoded);
    } else flags[key] = value;
  }
  requireValue(
    flags.as === 'bot',
    'Writes require --as bot. Never substitute a reader identity.',
  );
  requireValue(
    !flags.format || flags.format === 'json',
    'Only JSON output is available.',
  );
  requireValue(
    [...targets, ...required].every((k) => Object.hasOwn(flags, k)),
    'A required target or body is missing. Check the command help.',
  );
  requireValue(
    /^[A-Za-z0-9_-]{8,128}$/.test(flags[targets[0]]),
    'Use the exact resource ID, not an inferred destination.',
  );
  for (const [key, prefix] of [
    ['table-id', 'tbl'],
    ['field-id', 'fld'],
    ['record-id', 'rec'],
  ])
    if (flags[key])
      requireValue(
        resource.test(flags[key]) && flags[key].startsWith(prefix),
        'Use an unambiguous table, field or record ID.',
      );
  if (flags['sheet-id']) {
    requireValue(
      /^[a-zA-Z0-9_-]{1,128}$/.test(flags['sheet-id']) &&
        /^[A-Z]{1,3}[1-9]\d{0,6}(:[A-Z]{1,3}[1-9]\d{0,6})?$/.test(flags.range),
      'Use a sheet ID and an explicit A1 range.',
    );
    normalizeSheet(flags);
  }
  // 固定版接受单字段对象和只有一个元素的数组，Docx 省略格式时使用 XML。
  // 在生成逻辑步骤前消除同一命令的这些等价表示，重投不能形成第二次提交。
  if (
    command === 'base +field-create' &&
    Array.isArray(flags.json) &&
    flags.json.length === 1 &&
    record(flags.json[0])
  )
    flags.json = flags.json[0];
  if (args[0] === 'docs') flags['doc-format'] ??= 'xml';
  if (flags['doc-format'])
    requireValue(
      ['markdown', 'xml'].includes(flags['doc-format']),
      'Unsupported document format.',
    );
  if (flags['revision-id'])
    requireValue(
      /^[1-9]\d{0,12}$/.test(flags['revision-id']),
      'Use a valid revision.',
    );
  if (command === 'docs +update')
    requireValue(
      ['append', 'overwrite'].includes(flags.command),
      'This document operation is not in scope.',
    );
  const danger = flags['allow-overwrite'] || flags.command === 'overwrite';
  const yes = Boolean(flags.yes);
  delete flags.as;
  delete flags.format;
  delete flags.yes;
  const normalized = canonical(flags);
  const operations = children(command, normalized);
  requireValue(
    operations.length > 0 && operations.length <= 200,
    'Use between 1 and 200 items.',
  );
  const target = targets.map((k) => [k, flags[k]]);
  if (flags['record-id']) target.push(['record-id', flags['record-id']]);
  const resourceId = flags[targets[0]];
  const { resourceHash } = nativeWriteResource(command, resourceId);
  const binding = {
    command,
    resourceHash,
    targetHash: hash(target),
    payloadHash: hash(normalized),
    risk: danger ? highRisk : risk,
    yes,
    occurrence,
    items: operations.map((item, index) => hash([index, item])),
  };
  // 仅在已授权步骤实际领取后使用 --yes。不能靠模型提供该参数跳过审批。
  const argv = args.slice(0, 2);
  for (const [key, value] of Object.entries(normalized)) {
    if (typeof value === 'boolean') argv.push(`--${key}=${value}`);
    else
      argv.push(
        `--${key}`,
        typeof value === 'string' ? value : JSON.stringify(value),
      );
  }
  if (risk === highRisk) argv.push('--yes');
  return {
    binding,
    resourceId,
    argv,
    description: danger ? `${description}，将覆盖已有内容` : description,
    impact: describeImpact(command, normalized),
    reconcile: reconciliation(command, normalized),
    officialRisk: risk,
  };
}

async function updateConfirmation(executable, card, request) {
  const { binding, description } = request;
  const content = JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: '请发起人确认这一步' },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'plain_text',
          content: [
            `${card.label} · ${description}`,
            ...(request.impact ? [request.impact] : []),
            '本次涉及 ' +
              binding.items.length +
              ' 项，' +
              (card.visibility === 'private'
                ? '仅限本人范围'
                : '写入已授权的共享位置') +
              '。',
            ...(binding.occurrence > 1 ? ['将额外执行一份相同内容。'] : []),
            '目标摘要 ' +
              binding.targetHash.slice(0, 10) +
              '，内容摘要 ' +
              binding.payloadHash.slice(0, 10) +
              '。',
            '请核对本次请求。过期或拒绝后不执行，已完成步骤保留。',
          ].join('\n'),
        },
      },
      {
        tag: 'action',
        actions: [
          [card.approve, '确认执行', 'primary'],
          [card.decline, '拒绝', 'danger'],
        ].map(([ticket, label, type]) => ({
          tag: 'button',
          type,
          text: { tag: 'plain_text', content: label },
          value: { action: 'native_write', ticket },
        })),
      },
    ],
  });
  const result = await invokeLark(
    executable,
    ['im', 'messages', 'patch', '--message-id', card.cardId, '--data', '-'],
    'bot',
    card,
    JSON.stringify({ content }),
  );
  return result.ok;
}
const fail = (text) => ({ ok: false, text });
const unknown = () =>
  fail(
    'A write may have reached the target. Stop dependent operations. Only reconcile the original target with an authorized read. Do not resubmit.',
  );
const blocked = () =>
  fail(
    'Write not authorized or no longer available. Do not change identity, scope or retry.',
  );
export function nativeWriter(
  task,
  claim,
  execute,
  executable,
  patch = updateConfirmation,
) {
  let halted = false;
  let scope;
  const uncertain = (request) => {
    halted = true;
    scope = request.reconcile;
    return unknown();
  };
  async function write(args, occurrence = 1) {
    if (halted) return scope === undefined ? blocked() : unknown();
    let request;
    try {
      request = writeRequest(args, occurrence);
    } catch (error) {
      return fail(`Local check, nothing submitted. ${error.message}`);
    }
    const { binding, argv, officialRisk } = request;
    const name = binding.command;
    const help = await invokeLark(executable, [...args.slice(0, 2), '--help']);
    const levels = help.text.match(/^Risk: [a-z-]+[ \t]*$/gm);
    if (
      !help.ok ||
      levels?.length !== 1 ||
      levels[0].trim() !== `Risk: ${officialRisk}` ||
      !help.text.includes(`Usage:\n  lark-cli ${name} [flags]`) ||
      !help.text.match(/--as\s+string\s+identity type: user \| bot/) ||
      argv
        .filter((x) => x.startsWith('--'))
        .some(
          (flag) =>
            !help.text
              .split('\n')
              .some((line) =>
                line.trimStart().startsWith(`${flag.split('=')[0]} `),
              ),
        )
    )
      return fail(
        'No verified CLI definition for this operation. Nothing submitted.',
      );
    let issuing = false;
    let settled = false;
    let operation;
    const end = Math.min(Date.now() + 90000, task.deadline - 5000);
    try {
      if (Date.now() >= end) return blocked();
      let state = await claim('write_prepare', binding);
      while (state.status === 'card_pending' && Date.now() + 1000 < end) {
        await delay(1000);
        state = await claim('write_prepare', binding);
      }
      if (state.status === 'returned')
        return {
          ok: true,
          text: 'This step already returned. No additional write was made. Verify the original target, do not resubmit.',
        };
      if (state.status === 'unknown') return uncertain(request);
      if (!state.operationId) return blocked();
      operation = { ...binding, operationId: state.operationId };
      if (state.status === 'confirm') {
        if (!(await patch(executable, state, request))) throw new Error();
        state = { status: 'waiting' };
      }
      while (state.status === 'waiting' && Date.now() + 1000 < end) {
        await delay(1000);
        state = await claim('write_status', operation);
      }
      if (state.status !== 'ready' || Date.now() >= end) {
        if (state.status !== 'rejected')
          await claim('write_abandon', operation);
        halted = true;
        return fail(
          'Approval declined or expired. Stop this part. Earlier steps were not undone.',
        );
      }
      issuing = true;
      const auth = await claim('write_issue', {
        ...operation,
        resourceId: request.resourceId,
      });
      if (auth.status === 'unknown') return uncertain(request);
      if (auth.status !== 'issued' || !auth.accessToken || !auth.appId)
        throw new Error();
      const started = performance.now();
      let result;
      let outcome = 'UNKNOWN';
      let receipt;
      try {
        if (
          !Number.isSafeInteger(auth.deadline) ||
          Date.now() >= Math.min(auth.deadline, task.deadline)
        )
          throw new Error();
        result = await execute(
          { args: argv, identity: 'bot', command: args.slice(0, 2) },
          auth,
        );
        if (
          typeof result?.text !== 'string' ||
          result.text.includes(auth.accessToken)
        )
          throw new Error();
        if (result.ok === true) outcome = 'RETURNED';
      } finally {
        receipt = await claim('write_finished', {
          ...operation,
          outcome,
          elapsedMs: Math.round(performance.now() - started),
        });
        settled =
          receipt.status === 'accepted' || receipt.status === 'recorded';
      }
      if (receipt.status !== 'accepted') return uncertain(request);
      if (outcome !== 'RETURNED')
        return fail(`${uncertain(request).text} ${result.text}`);
      return { ok: true, text: result.text };
    } catch {
      if (settled) return uncertain(request);
      halted = true;
      try {
        // 原子关闭尚未领权的部分。若签发回包丢失，控制面必须保留已领取事实。
        const closed = await claim('write_abandon', operation ?? binding);
        if (closed.status !== 'rejected') return uncertain(request);
      } catch {
        if (issuing) return uncertain(request);
        return fail('No confirmed write authorization. Stop this operation.');
      }
      return blocked();
    }
  }
  write.permitsRead = (command) =>
    scope === undefined || sameTarget(scope, command);
  return write;
}
