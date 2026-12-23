import { expect, test } from 'bun:test';
import {
  executionProgressRequestSchema,
  larkProgressPolicySchema,
} from '../../src/execution-progress';

test('online phase requests accept only fixed versioned phases and their sequence', () => {
  const request = {
    schemaVersion: 1,
    attemptId: 'attempt',
    sequence: 1,
    phase: 'EXECUTING',
  };
  expect(executionProgressRequestSchema.safeParse(request).success).toBe(true);
  for (const invalid of [
    { ...request, message: 'private content' },
    { ...request, phase: 'COMPLETED' },
    { ...request, sequence: 3 },
    { ...request, schemaVersion: 2 },
  ])
    expect(executionProgressRequestSchema.safeParse(invalid).success).toBe(
      false,
    );
});

test('server policy rejects unlimited notification rates', () => {
  expect(larkProgressPolicySchema.parse({}).workspacePerMinute).toBe(30);
  expect(
    larkProgressPolicySchema.safeParse({ minimumIntervalMs: 1 }).success,
  ).toBe(false);
  expect(
    larkProgressPolicySchema.safeParse({ maximumNotifications: 100 }).success,
  ).toBe(false);
});
