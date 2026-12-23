import { expect, test } from 'bun:test';
import { analysisHash } from '../../src/lark-repository-analysis';
import {
  containsUnsafeAnalysisContent,
  isSafeAnalysisPath,
} from '../../src/repository-analysis-safety';

test('budget hashes survive JSONB object key reordering', () => {
  expect(analysisHash({ tier: 'low', nested: { a: 1, b: 2 } })).toBe(
    analysisHash({ nested: { b: 2, a: 1 }, tier: 'low' }),
  );
});
test('rejects sensitive literals before prompts and reports', () => {
  for (const value of [
    'token = "fixture-value"',
    'refreshToken: "fixture-value"',
    'clientSecret = "short"',
    'password="x"',
    'const clientSecret = `fixture`;',
    "const token: string = 'fixture';",
    'password: 1234',
    JSON.stringify({ safeSummary: 'const token: string = `fixture`;' }),
    'redis://fixture.invalid/0',
    'person@example.invalid',
    '-----BEGIN PRIVATE KEY-----',
  ]) {
    expect(containsUnsafeAnalysisContent(value)).toBe(true);
  }
  expect(
    containsUnsafeAnalysisContent(
      'A static function analysis without source fragments.',
    ),
  ).toBe(false);
});
test('denies traversal and sensitive report paths', () => {
  for (const path of [
    '../src/a.ts',
    '/etc/passwd',
    '.git/config',
    '.env.local',
    'secrets/a.ts',
    'data/users.json',
    'src/a.pem',
  ])
    expect(isSafeAnalysisPath(path)).toBe(false);
  expect(isSafeAnalysisPath('packages/db/src/execution-service.ts')).toBe(true);
});
