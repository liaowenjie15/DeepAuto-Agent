import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import type { GitHubFetch } from '../../src/actions';
import {
  checkPullIdentity,
  createGitHubMergeProvider,
  permitsHumanMerge,
  sameMergeSubject,
} from '../../src/pr-merge';

const repository = {
  id: 12,
  full_name: 'example/project',
  default_branch: 'main',
  archived: false,
  disabled: false,
  allow_squash_merge: true,
};
const scope = {
  repository: repository.full_name,
  repositoryId: '12',
  pullRequestNumber: 7,
};
const pull = {
  number: 7,
  base: { ref: 'main', repo: repository, sha: 'b'.repeat(40) },
  head: { ref: 'feature', repo: repository, sha: 'a'.repeat(40) },
  merged: false,
  merge_commit_sha: null,
  mergeable: true,
  mergeable_state: 'clean',
  state: 'open',
  draft: false,
};
const subject = {
  ...scope,
  headRef: 'feature',
  baseRef: 'main',
  headSha: pull.head.sha,
  baseSha: pull.base.sha,
};
test('拒绝 fork、默认分支、不可识别的 head，评审版本必须包含两端 SHA 和分支', () => {
  const original = checkPullIdentity(scope, repository, pull);
  expect(sameMergeSubject(subject, original)).toBe(true);
  for (const head of [
    { ...pull.head, repo: null },
    { ...pull.head, repo: { ...repository, id: 13 } },
    { ...pull.head, ref: 'main' },
    { ...pull.head, ref: '../main' },
  ]) {
    expect(() =>
      checkPullIdentity(scope, repository, { ...pull, head }),
    ).toThrow();
  }
  expect(
    sameMergeSubject(subject, { ...subject, headSha: 'd'.repeat(40) }),
  ).toBe(false);
  expect(
    sameMergeSubject(subject, { ...subject, baseSha: 'd'.repeat(40) }),
  ).toBe(false);
});

test('仓库写权限不替代受保护分支的规则和审核', () => {
  const rule = {
    type: 'pull_request',
    parameters: {
      required_approving_review_count: 1,
      allowed_merge_methods: ['squash'],
    },
  };
  expect(permitsHumanMerge([rule], null, false)).toBe(false);
  expect(permitsHumanMerge([rule], null, true)).toBe(true);
  expect(permitsHumanMerge([rule], { restrictions: { users: [] } }, true)).toBe(
    false,
  );
  expect(permitsHumanMerge([{ type: 'merge_queue' }], null, true)).toBe(false);
  expect(permitsHumanMerge([{ type: 'update' }], null, true)).toBe(false);
  expect(permitsHumanMerge([{ type: 'future_rule' }], null, true)).toBe(false);
});

function fakeProvider(handler: GitHubFetch) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return createGitHubMergeProvider(
    {
      appId: '1',
      installationId: '2',
      privateKey: privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString(),
    },
    scope,
    {
      apiUrl: 'https://example.invalid',
      fetch: async (url, init) => {
        if (String(url).endsWith('/access_tokens'))
          return Response.json({
            token: 'synthetic',
            expires_at: '2030-01-01T00:00:00.000Z',
          });
        if (String(url).endsWith('/repos/example/project'))
          return Response.json(repository);
        return handler(url, init);
      },
    },
  );
}

test('合并调用需要一次性许可且钉住 SHA，非确认成功的回包只进入待核对', async () => {
  const requests: string[] = [];
  const provider = fakeProvider(async (url, init) => {
    if (String(url).endsWith('/pulls/7')) return Response.json(pull);
    if (init?.method !== 'PUT' || !String(url).endsWith('/pulls/7/merge'))
      throw new Error('Unexpected request');
    requests.push(String(init.body));
    if (requests.length === 1) throw new Error('Response lost');
    return Response.json({
      merged: requests.length === 3,
      sha: 'd'.repeat(40),
    });
  });
  expect((await provider.squash(subject, async () => false)).state).toBe(
    'REJECTED',
  );
  expect(
    (
      await provider.squash(
        { ...subject, headSha: 'c'.repeat(40) },
        async () => true,
      )
    ).state,
  ).toBe('REJECTED');
  expect(requests).toHaveLength(0);
  expect((await provider.squash(subject, async () => true)).state).toBe(
    'UNKNOWN',
  );
  expect(requests).toHaveLength(1);
  expect(requests[0]).toBe(
    JSON.stringify({ sha: pull.head.sha, merge_method: 'squash' }),
  );
  expect((await provider.squash(subject, async () => true)).state).toBe(
    'UNKNOWN',
  );
  expect((await provider.squash(subject, async () => true)).state).toBe(
    'MERGED',
  );
});

test('源码分支被保护、有新提交或被其他 PR 引用时不会取得删除许可', async () => {
  const receipt = 'd'.repeat(40);
  let scenario = 'protected';
  let claims = 0;
  const provider = fakeProvider(async (url) => {
    if (String(url).endsWith('/pulls/7'))
      return Response.json({
        ...pull,
        merged: true,
        merge_commit_sha: receipt,
        state: 'closed',
      });
    if (String(url).endsWith('/branches/feature'))
      return Response.json({
        name: 'feature',
        protected: scenario === 'protected',
        commit: {
          sha: scenario === 'advanced' ? 'e'.repeat(40) : subject.headSha,
        },
      });
    if (String(url).includes('/pulls?'))
      return Response.json(
        String(url).includes('base=') ? [{ number: 8 }] : [],
      );
    throw new Error('Unexpected cleanup');
  });
  for (scenario of ['protected', 'advanced', 'other']) {
    expect(
      await provider.cleanup(subject, receipt, async () => {
        claims++;
        return false;
      }),
    ).toBe('SKIPPED');
  }
  expect(claims).toBe(0);
});

test('历史评审标记仍在但评审已撤销、已要求更改或缺少状态时不能发卡', async () => {
  const marker = '<!-- deepauto-pr-review:' + 'e'.repeat(64) + ' -->';
  let state: string | undefined;
  const provider = fakeProvider(async (url) => {
    if (!String(url).includes('/pulls/7/reviews?'))
      throw new Error('Unexpected review lookup');
    return Response.json([
      {
        id: 9,
        state,
        commit_id: subject.headSha,
        body: marker,
        user: { id: 11 },
      },
    ]);
  });
  for (state of ['DISMISSED', 'CHANGES_REQUESTED', undefined]) {
    expect(await provider.hasReview(subject, marker, 9n, '11')).toBe(false);
  }
  state = 'COMMENTED';
  expect(await provider.hasReview(subject, marker, 9n, '11')).toBe(true);
  expect(await provider.hasReview(subject, marker, 10n, '11')).toBe(false);
});
