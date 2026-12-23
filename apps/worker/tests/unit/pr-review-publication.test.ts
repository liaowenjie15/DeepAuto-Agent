import { expect, test } from 'bun:test';
import type { ClaimedPrReviewPublication } from '@deepauto/db';
import { renderReview } from '../../src/pr-review-publication';

test('keeps an invalid inline location in the total review with an explicit reason', () => {
  const baseSha = 'a'.repeat(40);
  const headSha = 'b'.repeat(40);
  const claim: ClaimedPrReviewPublication = {
    id: 'review-1',
    workspaceId: 'w',
    actorId: 'a',
    providerActorId: 'actor-1',
    providerRepositoryId: '1',
    repositoryFullName: 'example/project',
    pullRequestNumber: 7,
    marker: `<!-- deepauto-pr-review:${'c'.repeat(64)} -->`,
    baseSha,
    headSha,
    result: {
      status: 'completed',
      subject: {
        schemaVersion: 1,
        workspaceId: 'w',
        actorId: 'a',
        repositoryId: '1',
        pullRequestNumber: 7,
        baseSha,
        headSha,
        diffSha256: 'd'.repeat(64),
        changedFiles: [{ path: 'src/a.ts', kind: 'text' }],
      },
      coverage: [{ path: 'src/a.ts', status: 'reviewed' }],
      findings: [
        {
          category: 'correctness',
          severity: 'blocking',
          path: 'src/a.ts',
          line: 99,
          body: 'A changed branch can return the wrong value',
        },
      ],
      testGaps: [],
      checks: [
        {
          source: 'agent',
          name: 'project checks',
          status: 'not_run',
          reason: 'Read-only review did not execute code',
        },
      ],
    },
  };
  const review = renderReview(
    claim,
    {
      baseSha,
      headSha,
      mergeBaseSha: baseSha,
      diff: 'changed',
      diffSha256: 'd'.repeat(64),
      files: [
        {
          path: 'src/a.ts',
          kind: 'text',
          rightLineRanges: [{ start: 2, end: 3 }],
        },
      ],
    },
    { status: 'pending', details: 'CI is running' },
  );
  expect(review.comments).toEqual([]);
  expect(review.body).toContain('行内位置无法确认');
  expect(review.body).toContain('CI is running');
});
