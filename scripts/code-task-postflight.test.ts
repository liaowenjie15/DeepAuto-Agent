import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('postflight hashes the complete diff and counts actually changed test files', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepauto-code-task-postflight-'));
  const repository = join(root, 'repository');
  const state = join(root, 'state');
  mkdirSync(join(repository, 'src'), { recursive: true });
  mkdirSync(state);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repository });
  try {
    git('init', '-b', 'main');
    writeFileSync(
      join(repository, 'src', 'value.ts'),
      'export const value = 1;\n',
    );
    git('add', '--all');
    git(
      '-c',
      'user.name=DeepAuto Test',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-m',
      'base',
    );
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('switch', '-c', 'work');
    writeFileSync(
      join(repository, 'src', 'value.ts'),
      'export const value = 2;\n',
    );
    mkdirSync(join(repository, 'tests'));
    writeFileSync(
      join(repository, 'tests', 'value.test.ts'),
      'import { value } from "../src/value";\nif (value !== 2) throw new Error("wrong value");\n',
    );
    git('add', '-N', '--all');
    const diff = git(
      'diff',
      '--full-index',
      '--no-ext-diff',
      '--no-textconv',
      'origin/main',
    );
    const digest = createHash('sha256').update(diff).digest('hex');
    writeFileSync(
      join(state, 'agent-final.json'),
      JSON.stringify({
        diffSha256: digest,
        testDecision: 'tests_changed',
        testReason: 'The changed value needs an observable behavior check.',
        testScenarios: ['The exported value is now two'],
      }),
    );
    execFileSync(
      'node',
      [
        resolve('.github/scripts/code-task-postflight.mjs'),
        state,
        'origin/main',
      ],
      { cwd: repository },
    );
    const result = JSON.parse(
      readFileSync(join(state, 'postflight.json'), 'utf8'),
    );
    expect(result.validationOk).toBe(true);
    expect(result.testAssessment).toMatchObject({
      status: 'tests_changed',
      diffSha256: digest,
      productionFileCount: 1,
      testFileCount: 1,
      scenarioCount: 1,
    });
    expect(result.checks).toEqual([
      expect.objectContaining({
        source: 'agent',
        status: 'not_run',
        reasonCode: 'not_configured',
      }),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
