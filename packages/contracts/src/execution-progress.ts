import { z } from 'zod';

export const executionProgressPhaseSchema = z.enum([
  'EXECUTING',
  'CHECKING',
  'DELIVERING',
]);
export const executionProgressRequestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    attemptId: z.string().trim().min(1).max(128),
    sequence: z.number().int().min(1).max(3),
    phase: executionProgressPhaseSchema,
  })
  .refine(
    (value) =>
      (({ EXECUTING: 1, CHECKING: 2, DELIVERING: 3 }) as const)[value.phase] ===
      value.sequence,
  );

export type ExecutionProgressRequest = z.infer<
  typeof executionProgressRequestSchema
>;
export type TaskProgressView = {
  publicTaskId: string;
  phase:
    | 'QUEUED'
    | 'STARTED'
    | 'EXECUTING'
    | 'CHECKING'
    | 'DELIVERING'
    | 'CANCELLING'
    | 'COMPLETED'
    | 'FAILED'
    | 'CANCELLED'
    | 'UNKNOWN';
  observedAt: Date;
  freshness: 'recorded' | 'confirmed';
};

export const larkProgressPolicySchema = z.strictObject({
  minimumIntervalMs: z
    .number()
    .int()
    .min(60_000)
    .max(60 * 60_000)
    .default(60_000),
  chatWaitMs: z
    .number()
    .int()
    .min(60_000)
    .max(60 * 60_000)
    .default(120_000),
  waitingIntervalMs: z
    .number()
    .int()
    .min(5 * 60_000)
    .max(60 * 60_000)
    .default(10 * 60_000),
  maximumNotifications: z.number().int().min(1).max(20).default(20),
  workspacePerMinute: z.number().int().min(1).max(30).default(30),
});
export type LarkProgressPolicy = z.infer<typeof larkProgressPolicySchema>;
