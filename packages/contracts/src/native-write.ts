import { z } from 'zod';
import { codexFeishuNativeReadSchema } from './codex-feishu';
import { nativeWriteRules } from './native-write-rules';

export { nativeWriteResource } from './native-write-rules';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const command = codexFeishuNativeReadSchema.shape.command.refine((name) =>
  nativeWriteRules.has(name),
);

// 管理入口只接收资源摘要。授权在工作区内查验对应成员，申请凭据时始终取原消息的本人身份。
export const nativeWriteGrantsSchema = z
  .array(
    z.strictObject({
      memberId: id,
      chat: z.union([
        z.literal('direct'),
        z.string().regex(/^oc_[\w-]{1,128}$/),
      ]),
      resourceHash: digest,
      label: z.string().regex(/^[\p{L}\p{N} _-]{1,32}$/u),
      visibility: z.enum(['private', 'shared']),
      commands: z.array(command).min(1).max(32),
      // 只有受信 Skill 明确允许的首次 --yes 例外可以核对这一份精确授权。
      approved: z.array(digest).max(10).optional(),
    }),
  )
  .max(32)
  .refine(
    (rows) =>
      rows.every(
        (row) => row.chat === 'direct' || row.visibility === 'shared',
      ) &&
      new Set(
        rows.map((row) =>
          JSON.stringify([row.memberId, row.chat, row.resourceHash]),
        ),
      ).size === rows.length,
  );
export type NativeWriteGrant = z.infer<typeof nativeWriteGrantsSchema>[number];

const binding = z.strictObject({
  attemptId: id,
  targetHash: digest,
  payloadHash: digest,
  resourceHash: digest,
  command,
  risk: z.enum(['write', 'high-risk-write']),
  // 同一意图重投使用原位置。第二份相同内容必须单独确认，不能用编号绕开未知结果。
  occurrence: z.int().min(1).max(300),
  items: z.array(digest).min(1).max(200),
  yes: z.boolean(),
});
const existing = binding.extend({ operationId: id });

// 定位符只在签发前核权的请求中存在，不进入持久化层的绑定、确认与收据。
export const nativeWriteIssueSchema = existing.extend({
  action: z.literal('write_issue'),
  resourceId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
});

export const nativeWriteRequestSchema = z
  .discriminatedUnion('action', [
    binding.extend({ action: z.literal('write_prepare') }),
    existing.extend({ action: z.literal('write_status') }),
    existing.extend({ action: z.literal('write_issue') }),
    // 准备响应丢失时可按原指纹关闭未签发的步骤。已签发必须提供原操作标识。
    binding.extend({
      action: z.literal('write_abandon'),
      operationId: id.optional(),
    }),
    existing.extend({
      action: z.literal('write_finished'),
      outcome: z.enum(['RETURNED', 'UNKNOWN']),
      elapsedMs: codexFeishuNativeReadSchema.shape.elapsedMs,
    }),
  ])
  .refine((r) => {
    const rule = nativeWriteRules.get(r.command);
    if (!rule) return false;
    if (rule[4] === 'high-risk-write') return r.risk === 'high-risk-write';
    return (
      !r.yes &&
      (r.risk === 'write' ||
        r.command === 'docs +update' ||
        r.command === 'sheets +cells-set')
    );
  });
export type NativeWriteRequest = z.infer<typeof nativeWriteRequestSchema>;
