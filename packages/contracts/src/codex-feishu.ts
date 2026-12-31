import { z } from 'zod';
import { codexSmokeFailureStageSchema } from './codex-smoke';
import { classifyConversationSource } from './conversation-context';
import { isSafeExecutionSummary } from './execution-summary-safety';
import { officeSafeText } from './lark-office-read';

export const codexFeishuCapabilityId = 'codex.feishu-qa.v1';
export const codexFeishuWorkflow = 'deepauto-feishu-codex.yml';
export const codexFeishuAudience = 'deepauto-codex-feishu-v1';
export const codexFeishuAgentCapabilityId = 'codex.feishu-agent.v1';
export const codexFeishuAgentWorkflow = 'deepauto-feishu-agent.yml';
export const codexFeishuAgentAudience = 'deepauto-codex-feishu-agent-v1';
export const codexFeishuNativeCapabilityId = 'codex.feishu-native.v1';
export const codexFeishuNativeWorkflow = 'deepauto-feishu-native.yml';
export const codexFeishuNativeAudience = 'deepauto-codex-feishu-native-v1';
export const codexFeishuNativeV2CapabilityId = 'codex.feishu-native.v2';
export const codexFeishuNativeV2Workflow = 'deepauto-feishu-native-v2.yml';
export const codexFeishuNativeV2Audience = 'deepauto-codex-feishu-native-v2';
export const nativeCapabilityIds = [
  codexFeishuNativeCapabilityId,
  codexFeishuNativeV2CapabilityId,
] as const;
export function isNativeCapability(
  id: unknown,
): id is (typeof nativeCapabilityIds)[number] {
  return nativeCapabilityIds.some((value) => value === id);
}
export function nativeCapability(version: number) {
  if (version === 1) return codexFeishuNativeCapabilityId;
  if (version === 2) return codexFeishuNativeV2CapabilityId;
  throw new Error('Unsupported native version');
}
export const codexFeishuNativeDurationMinutes = 90;
export const codexFeishuAgentTools = ['read_skill', 'cli_help'] as const;
export const codexFeishuAgentToolLimit = 8;
export const codexFeishuQuestionIds = [
  codexFeishuCapabilityId,
  codexFeishuAgentCapabilityId,
] as const;
export function isFeishuQuestionCapability(
  id: unknown,
): id is (typeof codexFeishuQuestionIds)[number] {
  return codexFeishuQuestionIds.some((value) => value === id);
}
export const codexFeishuRunAttempt = 1;
export const codexFeishuAnswerLimit = 3_500;
export const codexFeishuSupplementVersion = 1;
export const codexFeishuEffortSchema = z.enum(['low', 'medium', 'high']);
export type CodexFeishuEffort = z.infer<typeof codexFeishuEffortSchema>;
export const codexFeishuGenerationSchema = z.literal([1, 2]);
export type CodexFeishuGeneration = z.infer<typeof codexFeishuGenerationSchema>;

// 首轮沿用空请求。只有受信工作流校验完第一版，才能申请第二轮或确认结束。
export const codexFeishuSessionSchema = z.union([
  z.strictObject({}),
  z.strictObject({
    attemptId: z.string().trim().min(1).max(128),
    completedGeneration: z.literal(1),
  }),
]);

export const codexFeishuPilotTextSchema = z
  .string()
  .min(1)
  .max(1_000)
  .refine((value) => value === value.trim())
  .refine(isSafeExecutionSummary);

// 只读问答可以讨论代码和方案，不允许将受保护的资源内容带入云端。
export const codexFeishuSupplementTextSchema =
  codexFeishuPilotTextSchema.refine(
    (text) => classifyConversationSource(text) !== 'RESOURCE_BOUND',
  );

// 原生任务只校验数据边界，资源链接、业务用语和查询方式都不参与分诊。
export const codexFeishuNativeTextSchema = z
  .string()
  .min(1)
  .max(16_000)
  .refine((value) => value.trim().length > 0 && officeSafeText(value));

const attempt = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const nativeReceiptId = z.string().regex(/^om_[A-Za-z0-9_-]{1,128}$/);
export const codexFeishuNativeClaimSchema = z.strictObject({
  attemptId: attempt,
  action: z.enum(['context', 'bot', 'user', 'delivery']),
});
export type NativeClaim = z.infer<typeof codexFeishuNativeClaimSchema>;
// 只核对原运行的停止意图，不能取得上下文、身份或交付权限。
export const codexFeishuNativeControlSchema = z.strictObject({
  attemptId: attempt,
  action: z.literal('control'),
});
// 只接受由本机官方帮助确认的命令名称。不能携带参数、资源标识或命令输出。
export const codexFeishuNativeReadSchema = z.strictObject({
  attemptId: attempt,
  action: z.literal('read_finished'),
  readId: attempt,
  command: z
    .string()
    .max(96)
    .regex(
      /^[a-z][a-z0-9_.-]* (?:\+[a-z][a-z0-9_.-]*|[a-z][a-z0-9_.-]* [a-z][a-z0-9_.-]*)$/,
    ),
  elapsedMs: z
    .number()
    .int()
    .nonnegative()
    .max(codexFeishuNativeDurationMinutes * 60_000),
  outcome: z.enum(['RETURNED', 'ERROR', 'UNKNOWN']),
});
export type NativeReadReceipt = z.infer<typeof codexFeishuNativeReadSchema>;
export const codexFeishuNativeCallbackSchema = z.strictObject({
  version: z.literal('codex-feishu-native-result.v1'),
  attemptId: attempt,
  result: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('COMPLETED'),
      messageId: nativeReceiptId,
      card: z.enum(['UPDATED', 'UNKNOWN', 'UNAVAILABLE']),
    }),
    z.strictObject({ status: z.literal('UNKNOWN') }),
    z.strictObject({
      status: z.literal('CANCELLED'),
      stopped: z.literal(true),
    }),
    z.strictObject({ status: z.literal('FAILED') }),
    z.strictObject({ status: z.literal('TIMED_OUT') }),
  ]),
});
// 两版的最终回调只结算交付。业务操作必须在原执行内单独领取和结算。
export const codexFeishuNativeV2CallbackSchema =
  codexFeishuNativeCallbackSchema.extend({
    version: z.literal('codex-feishu-native-result.v2'),
  });
export function nativeCallbackSchema(version: number) {
  if (version === 2) return codexFeishuNativeV2CallbackSchema;
  if (version === 1) return codexFeishuNativeCallbackSchema;
  throw new Error('Unsupported native callback');
}
export type CodexFeishuNativeCallback = z.infer<
  ReturnType<typeof nativeCallbackSchema>
>;

export const codexFeishuCallbackSchema = z.strictObject({
  attemptId: z.string().trim().min(1),
  generation: codexFeishuGenerationSchema.optional(),
  result: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('COMPLETED'),
      answerText: z
        .string()
        .trim()
        .min(1)
        .max(codexFeishuAnswerLimit)
        .refine(isSafeExecutionSummary),
    }),
    z.strictObject({
      status: z.literal('FAILED'),
      failureStage: codexSmokeFailureStageSchema,
    }),
    z.strictObject({ status: z.literal('TIMED_OUT') }),
  ]),
});

export type CodexFeishuCallback = z.infer<typeof codexFeishuCallbackSchema>;

// 工具执行必须绑定轮次，不能按旧工作流的无轮次协议交付。
export const codexFeishuAgentCallbackSchema = codexFeishuCallbackSchema
  .extend({
    version: z.literal('codex-feishu-agent-result.v1'),
    generation: codexFeishuGenerationSchema,
  })
  .refine(
    ({ result }) =>
      result.status !== 'COMPLETED' || officeSafeText(result.answerText),
  );
