import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { containsUnsafeAnalysisContent } from './repository-analysis-safety.mjs';

test('trusted runner blocks literal credentials and shares gateway content policy', async () => {
  for (const text of ['refreshToken="fixture"', 'clientSecret="x"', 'password="x"', 'token: "value"', 'const clientSecret = `fixture`;', "const token: string = 'fixture';", 'password: 1234']) assert.equal(containsUnsafeAnalysisContent(text), true);
  const gateway = await readFile(new URL('../../packages/db/src/repository-analysis-safety.ts', import.meta.url), 'utf8');
  const runner = await readFile(new URL('./repository-analysis-safety.mjs', import.meta.url), 'utf8');
  assert.equal(gateway.match(/const declaration = (.+);/)[1], runner.match(/const declaration = (.+);/)[1]);
});
