import { z } from 'zod';
import { codexSmokeFailureStageSchema } from './codex-smoke';
import { isSafeExecutionSummary } from './execution-summary-safety';

export const codexFeishuCapabilityId = 'codex.feishu-qa.v1';
export const codexFeishuWorkflow = 'deepauto-feishu-codex.yml';
export const codexFeishuAudience = 'deepauto-codex-feishu-v1';
export const codexFeishuRunAttempt = 1;
export const codexFeishuAnswerLimit = 3_500;

export const codexFeishuPilotTextSchema = z
  .string()
  .min(1)
  .max(1_000)
  .refine((value) => value === value.trim())
  .refine(isSafeExecutionSummary);

export const codexFeishuCallbackSchema = z.strictObject({
  attemptId: z.string().trim().min(1),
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
