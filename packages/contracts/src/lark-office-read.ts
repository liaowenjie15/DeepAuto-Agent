import { z } from 'zod';
import { isSafeExecutionSummary } from './execution-summary-safety';

export function officeSafeText(value: string) {
  // 飞书富文本里可能还包含序列化的 JSON，检查嵌套的密钥字段和带签名的临时下载地址。
  const text = value.replace(/\\+(?=["'])/g, '');
  return (
    isSafeExecutionSummary(text) &&
    !/(?:\b(?:(?:(?:user|tenant|app)[_-]?)?(?:refresh|access|id)[_-]?token|app[_-]?secret|client[_-]?secret|private[_-]?key|secret|password|api[_-]?key|authorization|cookie|session[_-]?id)["']?\s*[:=]|(?:密码|密钥|令牌|凭据)\s*[:：=]\s*\S|\b(?:sk-|gh[ousr]_)[\w-]{12,}|\beyJ[\w-]{5,}\.[\w-]+\.[\w-]*|[?&](?:x-(?:amz|tos)-signature|signature|sign|ticket|access_token|auth_key|session|token)=|accounts\.feishu\.cn\/open-apis\/authen)/iu.test(
      text,
    )
  );
}

// 授权页逐项校验应用已开通的权限。接口允许任选其一时，不要把未开通的替代权限也放进授权链接。
export const officeScopeGroups = {
  文档与云空间: [
    'docx:document:readonly',
    'docs:doc:readonly',
    'docs:permission.member:readonly',
    'docs:permission.member:retrieve',
    'docs:permission.member:auth',
    'drive:drive:readonly',
    'drive:drive.metadata:readonly',
    'drive:file:readonly',
    'drive:drive.search:readonly',
    'search:docs:read',
  ],
  知识库: ['wiki:wiki:readonly', 'wiki:space:retrieve', 'wiki:node:retrieve'],
  电子表格: ['sheets:spreadsheet:readonly', 'sheets:spreadsheet:read'],
  多维表格: [
    'bitable:app:readonly',
    'base:table:read',
    'base:field:read',
    'base:record:read',
    'base:view:read',
  ],
  通讯录: [
    'contact:user:search',
    'contact:user.base:readonly',
    'contact:contact.base:readonly',
    'contact:department.base:readonly',
    'contact:user.basic_profile:readonly',
  ],
  消息与群聊: [
    'im:message:readonly',
    'im:chat:readonly',
    'search:message',
    'im:chat:read',
    'im:chat.members:read',
    'im:message.group_msg:get_as_user',
    'im:message.p2p_msg:get_as_user',
  ],
  会议与纪要: [
    'vc:meeting.search:read',
    'vc:meeting.meetingevent:read',
    'vc:record:readonly',
    'vc:note:read',
  ],
  妙记: [
    'minutes:minutes:readonly',
    'minutes:minutes.basic:read',
    'minutes:minutes.search:read',
    'minutes:minutes.artifacts:read',
    'minutes:minutes.transcript:export',
  ],
  日历: [
    'calendar:calendar:readonly',
    'calendar:calendar.event:read',
    'calendar:calendar.free_busy:read',
  ],
  任务: ['task:task:read', 'task:tasklist:read', 'task:comment:read'],
} as const;

export const officeReadScopes = [
  'offline_access',
  ...Object.values(officeScopeGroups).flat(),
] as const;
export type OfficeReadScope = (typeof officeReadScopes)[number];

export type OfficeSource = keyof typeof officeScopeGroups;
export const officeReadSource = 'OFFICE_READ';
export const officeContextLifetimeMs = 24 * 60 * 60_000;
export const larkOAuthTokenTimeoutMs = 10_000;

// 一个任务的所有代次共用这些上限。与飞书接口的单次超时独立。
export const officeRunLimits = {
  deadlineMs: 90 * 60_000,
  summaryMs: 5 * 60_000,
  deliveryMs: 15_000,
  heartbeatMs: 15_000,
  leaseMs: 90_000,
  controlMs: 2_000,
  rescanMs: 5_000,
  stepMs: 120_000,
  workerConcurrency: 4,
  memberConcurrency: 2,
  readConcurrency: 3,
  steps: 300,
  inputTokens: 1_000_000,
  outputTokens: 50_000,
  reserveInput: 32_000,
  reserveOutput: 4_000,
  batchBytes: 240 * 1024,
  readBytes: 128 * 1024,
  retryMs: [5_000, 20_000],
} as const;

const budgetSchema = z.strictObject({
  minutes: z
    .number()
    .int()
    .gt(officeRunLimits.summaryMs / 60_000)
    .max(officeRunLimits.deadlineMs / 60_000),
  steps: z.number().int().gt(2).max(officeRunLimits.steps),
  inputTokens: z
    .number()
    .int()
    .gt(officeRunLimits.reserveInput)
    .max(officeRunLimits.inputTokens),
  outputTokens: z
    .number()
    .int()
    .gt(officeRunLimits.reserveOutput)
    .max(officeRunLimits.outputTokens),
});
export function officeBudget(value: unknown) {
  if (value === null)
    return {
      minutes: officeRunLimits.deadlineMs / 60_000,
      steps: officeRunLimits.steps,
      inputTokens: officeRunLimits.inputTokens,
      outputTokens: officeRunLimits.outputTokens,
    };
  return budgetSchema.parse(value);
}
export function requestedOfficeBudget(text: string) {
  const input = text.trim();
  if (input === '恢复默认飞书办公检索预算') return officeBudget(null);
  const match =
    /^设置飞书办公检索预算[，,\s]*(\d+)\s*分钟[，,\s]*(\d+)\s*步[，,\s]*输入\s*(\d+)[，,\s]*输出\s*(\d+)$/u.exec(
      input,
    );
  if (!match) return null;
  const parsed = budgetSchema.safeParse({
    minutes: Number(match[1]),
    steps: Number(match[2]),
    inputTokens: Number(match[3]),
    outputTokens: Number(match[4]),
  });
  return parsed.success ? parsed.data : null;
}

export function officeControl(text: string) {
  if (
    text.trim().startsWith('设置飞书办公检索预算') ||
    text.trim() === '恢复默认飞书办公检索预算' ||
    text.trim() === '查看飞书办公检索预算'
  )
    return 'budget';
  switch (text.trim()) {
    case '开启飞书云端执行':
      return 'enable_native';
    case '关闭飞书云端执行':
      return 'disable_native';
    case '开启飞书办公检索':
      return 'enable';
    case '关闭飞书办公检索':
      return 'disable';
    case '飞书授权状态':
    case '查看飞书授权':
      return 'status';
    case '授权飞书':
    case '飞书授权':
    case '重新授权飞书':
    case '补充飞书授权':
      return 'authorize';
    case '解除飞书授权':
    case '撤销飞书授权':
      return 'revoke';
    default:
      return null;
  }
}

export function officeStageText(
  run: { phase: string; leaseUntil: Date | null; deadlineAt: Date } | null,
  now: Date,
) {
  if (!run) return '正在准备检索';
  if (run.phase === 'DELIVERY') return '正在发送';
  if (run.deadlineAt <= now || (run.leaseUntil && run.leaseUntil <= now))
    return '等待核对运行状态';
  switch (run.phase) {
    case 'QUEUED':
      return '已受理，正在准备检索';
    case 'SEARCH':
      return '正在检索';
    case 'CHECKING':
      return '正在核对';
    case 'SUMMARY':
      return '正在整理';
    case 'RETRY':
      return '正在恢复';
    default:
      return '等待核对运行状态';
  }
}
