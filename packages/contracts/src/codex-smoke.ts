import { z } from 'zod';
import { isSafeExecutionSummary } from './execution-summary-safety';

export const codexSmokeCapabilityId = 'codex.smoke.v1';
export const codexSmokeRepository = 'liaowenjie15/DeepAuto-Agent';
export const codexSmokeRepositoryId = '1423344804';
export const codexSmokeAudience = 'deepauto-codex-smoke-v1';
export const codexSmokeRunAttempt = 1;
export const codexSmokeAnswerLimit = 4_000;
export const codexSmokeReconciliationGraceMilliseconds = 5 * 60_000;

export const codexSmokeReferenceSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
  .refine(isSafeExecutionSummary)
  .refine(
    (value) =>
      !/^(?:sk-|gh[ours]_|xox[baprs]-)[A-Za-z0-9_-]{15,}$/i.test(value),
  );

function sourceEventPrefix(workspaceId: string): string {
  return `codex-smoke:${workspaceId}:`;
}

export function codexSmokeSourceEventId(
  workspaceId: string,
  reference: string,
): string {
  return (
    sourceEventPrefix(workspaceId) + codexSmokeReferenceSchema.parse(reference)
  );
}

export function codexSmokeReferenceFromSourceEvent(
  workspaceId: string,
  sourceEventId: string,
): string | undefined {
  const prefix = sourceEventPrefix(workspaceId);
  if (!sourceEventId.startsWith(prefix)) return undefined;
  const reference = codexSmokeReferenceSchema.safeParse(
    sourceEventId.slice(prefix.length),
  );
  return reference.success ? reference.data : undefined;
}

export function codexSmokeInstruction(reference: string): string {
  const validated = codexSmokeReferenceSchema.parse(reference);
  return `Calculate 17 + 25. The acceptance reference is "${validated}". Reply with one line in the format <sum> | <reference>, preserving the reference exactly.`;
}

export function codexSmokeExpectedAnswer(reference: string): string {
  return `42 | ${codexSmokeReferenceSchema.parse(reference)}`;
}

export const codexSmokeFailureStageSchema = z.enum([
  'INSTALL_CLI',
  'MODEL_SESSION',
  'EXECUTE_CLI',
  'VALIDATE_ANSWER',
]);
