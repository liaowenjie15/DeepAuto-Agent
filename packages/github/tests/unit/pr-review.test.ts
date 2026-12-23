import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubFetch } from '../../src/actions';
import {
  createGitHubAppPullRequestReviewPublisher,
  findPublishedGitHubPullRequestReview,
  publishGitHubPullRequestReview,
  readGitHubCommitCi,
  readGitHubPullRequestDiff,
} from '../../src/pr-review';

test('reconciles only a review from the trusted bot on the fixed commit', async () => {
  const marker = `<!-- deepauto-pr-review:${'a'.repeat(64)} -->`;
  const headSha = 'b'.repeat(40);
  const request: GitHubFetch = async () =>
    Response.json([
      { id: 1, commit_id: headSha, body: marker, user: { id: 99 } },
      { id: 2, commit_id: 'c'.repeat(40), body: marker, user: { id: 10 } },
      { id: 3, commit_id: headSha, body: marker, user: { id: 10 } },
    ]);
  const found = await findPublishedGitHubPullRequestReview(
    'read-token',
    {
      repository: 'example/project',
      pullRequestNumber: 7,
      marker,
      headSha,
      botUserId: '10',
    },
    { fetch: request },
  );
  expect(found).toBe(3n);
});

test('reports missing and incomplete independent CI without claiming success', async () => {
  const input = {
    repository: 'example/project',
    pullRequestNumber: 7,
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
  };
  const workflowRun = {
    id: 71,
    path: '.github/workflows/validate.yml',
    event: 'pull_request',
    head_sha: input.headSha,
    pull_requests: [
      {
        number: input.pullRequestNumber,
        base: { sha: input.baseSha },
        head: { sha: input.headSha },
      },
    ],
    status: 'completed',
    conclusion: 'success',
  };
  expect(
    await readGitHubCommitCi('read-token', input, {
      fetch: async () => Response.json({ total_count: 0, workflow_runs: [] }),
    }),
  ).toEqual({
    status: 'pending',
    details: 'Validation workflow has not reported for this commit',
  });
  expect(
    (
      await readGitHubCommitCi('read-token', input, {
        fetch: async () =>
          Response.json({
            total_count: 101,
            workflow_runs: [workflowRun],
          }),
      })
    ).status,
  ).toBe('unknown');
  const check = (name: string, conclusion: string | null = 'success') => ({
    name,
    status: 'completed',
    conclusion,
  });
  const required = [
    check('actionlint'),
    check('workflow-boundary'),
    check('validate'),
  ];
  const ci = async (checkRuns: typeof required) =>
    readGitHubCommitCi('read-token', input, {
      fetch: async (url) =>
        String(url).includes('/jobs?')
          ? Response.json({ total_count: checkRuns.length, jobs: checkRuns })
          : Response.json({ total_count: 1, workflow_runs: [workflowRun] }),
    });
  expect((await ci([check('unrelated')])).status).toBe('unknown');
  expect((await ci(required)).status).toBe('passed');
  const syntheticMergeRun = { ...workflowRun, head_sha: 'c'.repeat(40) };
  expect(
    (
      await readGitHubCommitCi('read-token', input, {
        fetch: async (url) =>
          String(url).includes('/jobs?')
            ? Response.json({ total_count: required.length, jobs: required })
            : Response.json({
                total_count: 1,
                workflow_runs: [syntheticMergeRun],
              }),
      })
    ).status,
  ).toBe('passed');
  for (const pullRequest of [
    { ...workflowRun.pull_requests[0], number: 8 },
    { ...workflowRun.pull_requests[0], base: { sha: 'd'.repeat(40) } },
    { ...workflowRun.pull_requests[0], head: { sha: 'e'.repeat(40) } },
  ]) {
    expect(
      (
        await readGitHubCommitCi('read-token', input, {
          fetch: async () =>
            Response.json({
              total_count: 1,
              workflow_runs: [
                { ...syntheticMergeRun, pull_requests: [pullRequest] },
              ],
            }),
        })
      ).status,
    ).toBe('pending');
  }
  expect(
    (await ci([check('actionlint', 'failure'), ...required.slice(1)])).status,
  ).toBe('failed');
  expect(
    (
      await readGitHubCommitCi('read-token', input, {
        fetch: async () =>
          Response.json({
            total_count: 2,
            workflow_runs: [workflowRun, { ...workflowRun, id: 72 }],
          }),
      })
    ).status,
  ).toBe('unknown');
});

function git(checkoutDir: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: checkoutDir,
    encoding: 'utf8',
  }).trim();
}

async function withPullRequestFixture(
  run: (fixture: {
    checkoutDir: string;
    baseSha: string;
    headSha: string;
  }) => Promise<void>,
): Promise<void> {
  const checkoutDir = mkdtempSync(join(tmpdir(), 'deepauto-pr-review-'));
  try {
    git(checkoutDir, 'init', '-q');
    writeFileSync(join(checkoutDir, 'feature.ts'), 'export const value = 1;\n');
    git(checkoutDir, 'add', '--all');
    git(
      checkoutDir,
      '-c',
      'user.name=DeepAuto Test',
      '-c',
      'user.email=deepauto@example.invalid',
      'commit',
      '-qm',
      'base',
    );
    const baseSha = git(checkoutDir, 'rev-parse', 'HEAD');

    writeFileSync(
      join(checkoutDir, 'feature.ts'),
      `export const value = '${'x'.repeat(12_000)}';\n`,
    );
    writeFileSync(join(checkoutDir, 'sample.bin'), Buffer.from([0, 1, 2, 3]));
    git(checkoutDir, 'add', '--all');
    git(
      checkoutDir,
      '-c',
      'user.name=DeepAuto Test',
      '-c',
      'user.email=deepauto@example.invalid',
      'commit',
      '-qm',
      'head',
    );
    const headSha = git(checkoutDir, 'rev-parse', 'HEAD');
    await run({ checkoutDir, baseSha, headSha });
  } finally {
    rmSync(checkoutDir, { recursive: true, force: true });
  }
}

function reviewTarget(baseSha: string, headSha: string) {
  return {
    base: { sha: baseSha, repo: { id: 100 } },
    head: { sha: headSha, repo: { id: 101, fork: true } },
  };
}

test('reads a complete diff larger than 10 KB and classifies binary files', async () => {
  await withPullRequestFixture(async ({ checkoutDir, baseSha, headSha }) => {
    const diff = await readGitHubPullRequestDiff({
      checkoutDir,
      baseSha,
      headSha,
    });

    expect(Buffer.byteLength(diff.diff)).toBeGreaterThan(10_000);
    expect(diff.diff).toContain('x'.repeat(12_000));
    expect(diff.diffSha256).toBe(
      createHash('sha256').update(diff.diff).digest('hex'),
    );
    expect(diff.files).toEqual([
      {
        path: 'feature.ts',
        kind: 'text',
        rightLineRanges: [{ start: 1, end: 1 }],
      },
      { path: 'sample.bin', kind: 'binary', rightLineRanges: [] },
    ]);
  });
});

test('publishes a fork PR review only on the fixed head and a changed line', async () => {
  await withPullRequestFixture(async ({ checkoutDir, baseSha, headSha }) => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
    const diff = await readGitHubPullRequestDiff({
      checkoutDir,
      baseSha,
      headSha,
    });
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const body = `<!-- deepauto-pr-review:${'a'.repeat(64)} -->\nReview summary`;
    const request: GitHubFetch = async (url, init) => {
      requests.push({ url: String(url), init });
      if (requests.length === 1) {
        return Response.json({
          token: 'installation-token',
          expires_at: '2026-10-21T01:00:00.000Z',
        });
      }
      return init?.method === 'POST'
        ? Response.json(
            { id: 321, commit_id: headSha, body, user: { id: 77 } },
            { status: 201 },
          )
        : Response.json(reviewTarget(baseSha, headSha));
    };

    const publisher = createGitHubAppPullRequestReviewPublisher(
      {
        appId: '5398938',
        installationId: '173461210',
        privateKey: privateKey
          .export({ format: 'pem', type: 'pkcs8' })
          .toString(),
      },
      { fetch: request, now: () => new Date('2026-10-21T00:00:00.000Z') },
    );
    await publisher.publish({
      repository: 'example/project',
      pullRequestNumber: 7,
      expectedBaseRepositoryId: '100',
      expectedBaseSha: baseSha,
      expectedHeadSha: headSha,
      expectedDiffSha256: diff.diffSha256,
      checkoutDir,
      body,
      event: 'COMMENT',
      comments: [{ path: 'feature.ts', line: 1, body: 'Cover this behavior' }],
    });

    expect(requests).toHaveLength(3);
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      repositories: ['project'],
      permissions: { pull_requests: 'write' },
    });
    expect(JSON.parse(String(requests[2]?.init?.body))).toEqual({
      commit_id: headSha,
      body,
      event: 'COMMENT',
      comments: [
        {
          path: 'feature.ts',
          line: 1,
          side: 'RIGHT',
          body: 'Cover this behavior',
        },
      ],
    });
  });
});

test('rejects a changed PR head and an invalid line before publication', async () => {
  await withPullRequestFixture(async ({ checkoutDir, baseSha, headSha }) => {
    const diff = await readGitHubPullRequestDiff({
      checkoutDir,
      baseSha,
      headSha,
    });
    const input = {
      repository: 'example/project',
      pullRequestNumber: 7,
      expectedBaseRepositoryId: '100',
      expectedBaseSha: baseSha,
      expectedHeadSha: headSha,
      expectedDiffSha256: diff.diffSha256,
      checkoutDir,
      body: `<!-- deepauto-pr-review:${'a'.repeat(64)} -->\nReview summary`,
      event: 'COMMENT' as const,
      comments: [{ path: 'feature.ts', line: 1, body: 'Cover this behavior' }],
    };
    const staleRequests: string[] = [];
    const staleRequest: GitHubFetch = async (url) => {
      staleRequests.push(String(url));
      return Response.json(reviewTarget(baseSha, 'd'.repeat(40)));
    };
    await expect(
      publishGitHubPullRequestReview('scoped-token', input, {
        fetch: staleRequest,
      }),
    ).rejects.toThrow('changed or is unavailable');
    expect(staleRequests).toHaveLength(1);

    const lineRequests: Array<{ init?: RequestInit }> = [];
    const lineRequest: GitHubFetch = async (_url, init) => {
      lineRequests.push({ init });
      return Response.json(reviewTarget(baseSha, headSha));
    };
    await expect(
      publishGitHubPullRequestReview(
        'scoped-token',
        { ...input, comments: [{ ...input.comments[0]!, line: 20 }] },
        { fetch: lineRequest },
      ),
    ).rejects.toThrow('outside the PR diff');
    expect(lineRequests).toHaveLength(1);
  });
});

test('tracks the new path and changed line of a renamed file', async () => {
  const checkoutDir = mkdtempSync(join(tmpdir(), 'deepauto-pr-rename-'));
  try {
    git(checkoutDir, 'init', '-q');
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    writeFileSync(join(checkoutDir, 'before.ts'), `${lines.join('\n')}\n`);
    git(checkoutDir, 'add', '--all');
    git(
      checkoutDir,
      '-c',
      'user.name=DeepAuto Test',
      '-c',
      'user.email=deepauto@example.invalid',
      'commit',
      '-qm',
      'base',
    );
    const baseSha = git(checkoutDir, 'rev-parse', 'HEAD');
    renameSync(join(checkoutDir, 'before.ts'), join(checkoutDir, 'after.ts'));
    writeFileSync(
      join(checkoutDir, 'after.ts'),
      `${lines.join('\n')}\nline 21\n`,
    );
    git(checkoutDir, 'add', '--all');
    git(
      checkoutDir,
      '-c',
      'user.name=DeepAuto Test',
      '-c',
      'user.email=deepauto@example.invalid',
      'commit',
      '-qm',
      'head',
    );
    const headSha = git(checkoutDir, 'rev-parse', 'HEAD');

    const diff = await readGitHubPullRequestDiff({
      checkoutDir,
      baseSha,
      headSha,
    });
    expect(diff.files).toEqual([
      {
        path: 'after.ts',
        kind: 'text',
        rightLineRanges: [{ start: 21, end: 21 }],
      },
    ]);
  } finally {
    rmSync(checkoutDir, { recursive: true, force: true });
  }
});
