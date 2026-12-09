import { expect, test } from 'bun:test';
import { containsSensitiveReviewContent } from '../.github/scripts/pr-review-sensitive.mjs';

test('excludes a phone number before a review patch reaches the model', () => {
  expect(containsSensitiveReviewContent('+ contact = "13800138000"')).toBe(
    true,
  );
  expect(containsSensitiveReviewContent('+ contact = "+86 13800138000"')).toBe(
    true,
  );
  expect(
    containsSensitiveReviewContent(
      '+ DATABASE_URL=postgresql://db.example.invalid/private',
    ),
  ).toBe(true);
  expect(
    containsSensitiveReviewContent(
      '+ Authorization: Bearer opaque-example-token',
    ),
  ).toBe(true);
  expect(containsSensitiveReviewContent('+ const answer = 42')).toBe(false);
});
