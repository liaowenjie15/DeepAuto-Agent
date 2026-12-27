import { z } from 'zod';
import { codexSmokeFailureStageSchema } from './codex-smoke';
import { classifyConversationSource } from './conversation-context';
import { isSafeExecutionSummary } from './execution-summary-safety';

export const codexFeishuCapabilityId = 'codex.feishu-qa.v1';
export const codexFeishuWorkflow = 'deepauto-feishu-codex.yml';
export const codexFeishuAudience = 'deepauto-codex-feishu-v1';
export const codexFeishuRunAttempt = 1;
export const codexFeishuAnswerLimit = 3_500;
export const codexFeishuSupplementVersion = 1;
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
