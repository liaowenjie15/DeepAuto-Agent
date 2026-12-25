import { expect, test } from 'bun:test';
import { createLarkTokenCipher } from '../../src/lark-token-cipher';
import { sealMergeAction, verifyMergeAction } from '../../src/pr-merge';

test('合并批准只适用于当前投递、原租户、负责人、版本、提交和到期时间', () => {
  const cipher = createLarkTokenCipher(Buffer.alloc(32, 1).toString('base64'));
  const row = {
    id: 'merge',
    workspaceId: 'workspace',
    appId: 'cli_demo',
    tenantKey: 'tenant',
    ownerId: 'owner',
    expiresAt: new Date(10000),
    headRef: 'feature',
    baseRef: 'main',
    review: {
      id: 'review',
      providerRepositoryId: '11',
      pullRequestNumber: 7,
      baseSha: 'b'.repeat(40),
      headSha: 'a'.repeat(40),
      reviewVersion: 1,
    },
  };
  const ticket = sealMergeAction(cipher, row, 'group');
  expect(verifyMergeAction(cipher, row, 'group', ticket)).toBe(true);
  expect(verifyMergeAction(cipher, row, 'private', ticket)).toBe(false);
  for (const change of [
    { workspaceId: 'other' },
    { tenantKey: 'other' },
    { appId: 'other' },
    { ownerId: 'other' },
    { expiresAt: new Date(10001) },
    { headRef: 'different' },
    { review: { ...row.review, headSha: 'c'.repeat(40) } },
    { review: { ...row.review, reviewVersion: 2 } },
  ]) {
    expect(
      verifyMergeAction(cipher, { ...row, ...change }, 'group', ticket),
    ).toBe(false);
  }
});
