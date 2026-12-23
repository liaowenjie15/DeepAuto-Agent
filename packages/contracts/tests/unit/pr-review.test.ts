import { expect, test } from 'bun:test';
import {
  prReviewCheckSchema,
  prReviewResultSchema,
  prReviewSubjectSchema,
} from '../../src/pr-review';

const subject = {
  schemaVersion: 1,
  workspaceId: 'workspace-1',
  actorId: 'actor-1',
  repositoryId: 'repository-1',
  pullRequestNumber: 12,
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  diffSha256: 'c'.repeat(64),
  changedFiles: [
    { path: 'src/feature.ts', kind: 'text' },
    { path: 'assets/sample.png', kind: 'binary' },
  ],
} as const;

const result = {
  subject,
  status: 'completed',
  coverage: [
    { path: 'src/feature.ts', status: 'reviewed' },
    {
      path: 'assets/sample.png',
      status: 'not_reviewed',
      reason: 'Binary file has no text diff',
    },
  ],
  findings: [],
  testGaps: [{ path: 'src/feature.ts', behavior: 'Rejects an expired claim' }],
  checks: [],
} as const;

test('accepts a complete text review with binary content disclosed separately', () => {
  expect(prReviewResultSchema.safeParse(result).success).toBe(true);
});

test('rejects duplicate changed paths and missing file coverage', () => {
  expect(
    prReviewSubjectSchema.safeParse({
      ...subject,
      changedFiles: [subject.changedFiles[0], subject.changedFiles[0]],
    }).success,
  ).toBe(false);
  expect(
    prReviewResultSchema.safeParse({
      ...result,
      coverage: result.coverage.slice(0, 1),
    }).success,
  ).toBe(false);
});

test('rejects a completed result when a text diff was not reviewed', () => {
  expect(
    prReviewResultSchema.safeParse({
      ...result,
      coverage: [
        {
          path: 'src/feature.ts',
          status: 'not_reviewed',
          reason: 'Model context was interrupted',
        },
        result.coverage[1],
      ],
    }).success,
  ).toBe(false);
});

test('requires a reason for incomplete reviews and real check exit codes', () => {
  expect(
    prReviewResultSchema.safeParse({ ...result, status: 'incomplete' }).success,
  ).toBe(false);
  expect(
    prReviewCheckSchema.safeParse({
      source: 'agent',
      name: 'unit tests',
      status: 'passed',
      command: 'bun run test:unit',
    }).success,
  ).toBe(false);
});
