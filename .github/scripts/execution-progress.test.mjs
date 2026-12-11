import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('disabled or unavailable progress exits successfully without output', () => {
  for (const enabled of ['false', 'true']) {
    const result = spawnSync(
      process.execPath,
      [
        '.github/scripts/execution-progress.mjs',
        '/nonexistent',
        'EXECUTING',
        '1',
      ],
      {
        env: { PATH: process.env.PATH, DEEPAUTO_PROGRESS_ENABLED: enabled },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
});
