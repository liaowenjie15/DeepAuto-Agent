import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createGitHubInstallationAccessToken,
  type GitHubAppClientOptions,
  type GitHubAppCredentials,
  type GitHubAppInstallationPermissions,
} from './actions';
import {
  findPublishedGitHubPullRequestReview,
  readGitHubCommitCi,
} from './pr-review';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const repo = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/)
  .refine((s) => !s.includes('/..') && !s.endsWith('/.'));
const id = z.number().int().positive();
const ref = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      !value.startsWith('-') &&
      !value.endsWith('.') &&
      !value.includes('..') &&
      value
        .split('/')
        .every(
          (part) =>
            /^[\p{L}\p{N}_.-]+$/u.test(part) &&
            !part.startsWith('.') &&
            !part.endsWith('.lock'),
        ),
  );
const branch = z.object({ repo: z.object({ id, full_name: repo }), ref, sha });
const pull = z.object({
  number: id,
  head: branch,
  base: branch,
  state: z.enum(['open', 'closed']),
  draft: z.boolean(),
  merged: z.boolean(),
  merge_commit_sha: sha.nullable(),
  mergeable: z.boolean().nullable(),
  mergeable_state: z.string().nullable(),
});
const metadata = z.object({
  id,
  full_name: repo,
  default_branch: ref,
  allow_squash_merge: z.boolean().optional(),
  archived: z.boolean(),
  disabled: z.boolean(),
});
const branchInfo = z.object({
  name: ref,
  protected: z.boolean(),
  commit: z.object({ sha }),
});
const rule = z.object({
  type: z.string(),
  parameters: z
    .object({
      required_approving_review_count: z
        .number()
        .int()
        .nonnegative()
        .optional(),
      require_code_owner_review: z.boolean().optional(),
      allowed_merge_methods: z.array(z.string()).optional(),
    })
    .optional(),
});
const protection = z.object({
  restrictions: z.unknown().optional(),
  lock_branch: z.object({ enabled: z.boolean() }).optional(),
  required_pull_request_reviews: z
    .object({
      required_approving_review_count: z.number().int().nonnegative(),
      require_code_owner_reviews: z.boolean(),
    })
    .nullish(),
});
const decision = z.object({
  errors: z.never().optional(),
  data: z.object({
    repository: z.object({
      databaseId: id,
      pullRequest: z.object({
        number: id,
        baseRefOid: sha,
        headRefOid: sha,
        reviewDecision: z
          .enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])
          .nullable(),
        mergeStateStatus: z.string(),
      }),
    }),
  }),
});

export type MergeSubject = {
  repository: string;
  repositoryId: string;
  pullRequestNumber: number;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
};
export type PullObservation = MergeSubject & {
  merged: boolean;
  mergeSha: string | null;
  open: boolean;
  draft: boolean;
  mergeable: boolean;
  squashAllowed: boolean;
};
export function sameMergeSubject(a: MergeSubject, b: MergeSubject) {
  return (
    a.repository === b.repository &&
    a.repositoryId === b.repositoryId &&
    a.pullRequestNumber === b.pullRequestNumber &&
    a.headRef === b.headRef &&
    a.headSha === b.headSha &&
    a.baseRef === b.baseRef &&
    a.baseSha === b.baseSha
  );
}
export function checkPullIdentity(
  input: Pick<
    MergeSubject,
    'repository' | 'repositoryId' | 'pullRequestNumber'
  >,
  repoData: unknown,
  pullData: unknown,
): PullObservation {
  const info = metadata.parse(repoData);
  const pr = pull.parse(pullData);
  if (
    String(info.id) !== input.repositoryId ||
    info.full_name !== input.repository ||
    info.archived ||
    info.disabled ||
    pr.number !== input.pullRequestNumber ||
    pr.base.repo.id !== info.id ||
    pr.head.repo.id !== info.id ||
    pr.head.repo.full_name !== info.full_name ||
    pr.base.repo.full_name !== info.full_name ||
    pr.head.ref === info.default_branch ||
    pr.base.ref !== info.default_branch ||
    pr.base.ref !== 'main'
  )
    throw new Error('Unexpected PR identity');
  return {
    ...input,
    baseRef: pr.base.ref,
    baseSha: pr.base.sha,
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    open: pr.state === 'open',
    merged: pr.merged,
    mergeSha: pr.merge_commit_sha,
    draft: pr.draft,
    mergeable: pr.mergeable === true && pr.mergeable_state === 'clean',
    squashAllowed: info.allow_squash_merge === true,
  };
}

export function permitsHumanMerge(
  rulesData: unknown,
  protectionData: unknown,
  approved: boolean,
) {
  const rules = z.array(rule).parse(rulesData);
  const classic =
    protectionData === null ? null : protection.parse(protectionData);
  // 不能推断某个 App 具备的绕过权限也属于点击者。限制推送、合并队列及未知规则一律停止。
  if (classic?.restrictions != null || classic?.lock_branch?.enabled)
    return false;
  const reviews = classic?.required_pull_request_reviews;
  if (
    reviews &&
    (reviews.required_approving_review_count > 0 ||
      reviews.require_code_owner_reviews) &&
    !approved
  )
    return false;
  for (const r of rules) {
    if (r.type === 'pull_request') {
      const p = r.parameters;
      if (
        !p ||
        p.required_approving_review_count === undefined ||
        (p.allowed_merge_methods &&
          !p.allowed_merge_methods.includes('squash')) ||
        ((p.required_approving_review_count > 0 ||
          p.require_code_owner_review) &&
          !approved)
      )
        return false;
    } else if (
      ![
        'creation',
        'deletion',
        'non_fast_forward',
        'required_linear_history',
        'required_status_checks',
        'required_conversation_resolution',
      ].includes(r.type)
    )
      return false;
  }
  return true;
}

export function createGitHubMergeProvider(
  credentials: GitHubAppCredentials,
  config: { repository: string; repositoryId: string },
  options: GitHubAppClientOptions = {},
) {
  const { repository, repositoryId } = config;
  const request = options.fetch ?? fetch;
  const api = (options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const url = api + '/repos/' + repository;
  const token = async (permissions: GitHubAppInstallationPermissions) => {
    repo.parse(repository);
    if (!/^[1-9]\d*$/.test(repositoryId))
      throw new Error('Invalid repository id');
    return (
      await createGitHubInstallationAccessToken(
        credentials,
        repository,
        options,
        permissions,
      )
    ).token;
  };
  const headers = (credential: string) => ({
    Authorization: 'Bearer ' + credential,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  });
  async function read(path: string, credential: string): Promise<unknown> {
    const result = await request(url + path, {
      headers: headers(credential),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    });
    if (!result.ok) throw new Error('GitHub metadata unavailable');
    return result.json();
  }
  async function observe(number: number, credential: string) {
    const [info, pr] = await Promise.all([
      read('', credential),
      read('/pulls/' + id.parse(number), credential),
    ]);
    return checkPullIdentity(
      { repository, repositoryId, pullRequestNumber: number },
      info,
      pr,
    );
  }
  function assertSubject(s: MergeSubject) {
    if (
      s.repository !== repository ||
      s.repositoryId !== repositoryId ||
      s.baseRef !== 'main' ||
      s.headRef === s.baseRef
    )
      throw new Error('PR authorization mismatch');
    id.parse(s.pullRequestNumber);
    ref.parse(s.headRef);
    sha.parse(s.headSha);
    sha.parse(s.baseSha);
  }
  async function eligible(s: MergeSubject) {
    assertSubject(s);
    const access = await token({
      contents: 'read',
      pull_requests: 'read',
      actions: 'read',
    });
    const pr = await observe(s.pullRequestNumber, access);
    if (pr.merged) return 'merged' as const;
    if (!sameMergeSubject(s, pr) || !pr.open) return 'stale' as const;
    if (pr.draft || !pr.mergeable || !pr.squashAllowed)
      return 'blocked' as const;
    const ci = await readGitHubCommitCi(
      access,
      { ...s, headBranch: s.headRef },
      options,
    );
    if (ci.status !== 'passed') return 'blocked' as const;
    const [owner, name] = repository.split('/');
    const response = await request(api + '/graphql', {
      method: 'POST',
      headers: headers(access),
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
      body: JSON.stringify({
        query:
          'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){databaseId pullRequest(number:$number){number baseRefOid headRefOid reviewDecision mergeStateStatus}}}',
        variables: { owner, name, number: s.pullRequestNumber },
      }),
    });
    if (!response.ok) throw new Error('Required reviews unavailable');
    const data = decision.parse(await response.json()).data.repository;
    const current = data.pullRequest;
    if (
      String(data.databaseId) !== repositoryId ||
      current.number !== s.pullRequestNumber ||
      current.baseRefOid !== s.baseSha ||
      current.headRefOid !== s.headSha
    )
      return 'stale' as const;
    if (
      current.mergeStateStatus !== 'CLEAN' ||
      (current.reviewDecision !== null && current.reviewDecision !== 'APPROVED')
    )
      return 'blocked' as const;
    const base = branchInfo.parse(await read('/branches/main', access));
    if (base.name !== s.baseRef || base.commit.sha !== s.baseSha)
      return 'stale' as const;
    const rules = z
      .array(rule)
      .parse(await read('/rules/branches/main', access));
    let classic: unknown = null;
    if (base.protected) {
      const adminRead = await token({ administration: 'read' });
      const result = await request(url + '/branches/main/protection', {
        headers: headers(adminRead),
        signal: AbortSignal.timeout(10000),
        redirect: 'error',
      });
      if (result.ok) classic = protection.parse(await result.json());
      else if (result.status !== 404 || !rules.length)
        throw new Error('Branch protection unavailable');
    }
    return permitsHumanMerge(
      rules,
      classic,
      current.reviewDecision === 'APPROVED',
    )
      ? ('ready' as const)
      : ('blocked' as const);
  }
  return {
    async inspect(number: number) {
      return observe(
        number,
        await token({ contents: 'read', pull_requests: 'read' }),
      );
    },
    async inspectEditable(number: number) {
      const access = await token({ contents: 'read', pull_requests: 'read' });
      const pr = await observe(number, access);
      if (!pr.open || pr.merged) throw new Error('PR unavailable');
      const head = branchInfo.parse(
        await read('/branches/' + encodeURIComponent(pr.headRef), access),
      );
      if (
        head.name !== pr.headRef ||
        head.commit.sha !== pr.headSha ||
        head.protected
      )
        throw new Error('PR head unavailable');
      return pr;
    },
    eligible,
    async hasReview(
      s: MergeSubject,
      marker: string,
      reviewId: bigint,
      botUserId: string,
    ) {
      assertSubject(s);
      const access = await token({ pull_requests: 'read' });
      return (
        reviewId ===
        (await findPublishedGitHubPullRequestReview(
          access,
          {
            repository,
            pullRequestNumber: s.pullRequestNumber,
            headSha: s.headSha,
            marker,
            botUserId,
            requirePassing: true,
          },
          options,
        ))
      );
    },
    async squash(
      s: MergeSubject,
      claim: () => Promise<boolean>,
    ): Promise<
      { state: 'MERGED'; sha: string } | { state: 'REJECTED' | 'UNKNOWN' }
    > {
      assertSubject(s);
      const access = await token({ contents: 'write', pull_requests: 'read' });
      const current = await observe(s.pullRequestNumber, access);
      if (
        !sameMergeSubject(s, current) ||
        !current.open ||
        current.merged ||
        current.draft ||
        !current.squashAllowed ||
        !current.mergeable ||
        !(await claim())
      )
        return { state: 'REJECTED' };
      // 一旦取得发送权，超时、无效回包和服务端错误全部只读对账。
      try {
        const result = await request(
          url + '/pulls/' + s.pullRequestNumber + '/merge',
          {
            method: 'PUT',
            headers: headers(access),
            redirect: 'error',
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({ sha: s.headSha, merge_method: 'squash' }),
          },
        );
        if ([403, 404, 405, 409, 422].includes(result.status))
          return { state: 'REJECTED' };
        if (result.status !== 200) return { state: 'UNKNOWN' };
        const receipt = z
          .object({ merged: z.literal(true), sha })
          .safeParse(await result.json());
        return receipt.success
          ? { state: 'MERGED', sha: receipt.data.sha }
          : { state: 'UNKNOWN' };
      } catch {
        return { state: 'UNKNOWN' };
      }
    },
    async cleanup(
      s: MergeSubject,
      mergeSha: string,
      claim: () => Promise<boolean>,
    ) {
      assertSubject(s);
      const access = await token({ contents: 'read', pull_requests: 'read' });
      const pr = await observe(s.pullRequestNumber, access);
      if (
        !pr.merged ||
        pr.mergeSha !== sha.parse(mergeSha) ||
        pr.headRef !== s.headRef ||
        pr.headSha !== s.headSha
      )
        return 'SKIPPED' as const;
      const head = branchInfo.parse(
        await read('/branches/' + encodeURIComponent(s.headRef), access),
      );
      if (
        head.name !== s.headRef ||
        head.commit.sha !== s.headSha ||
        head.protected
      )
        return 'SKIPPED' as const;
      const [owner] = repository.split('/');
      for (const filter of [
        'head=' + encodeURIComponent(owner + ':' + s.headRef),
        'base=' + encodeURIComponent(s.headRef),
      ]) {
        const other = z
          .array(z.object({ number: id }))
          .parse(await read('/pulls?state=open&per_page=1&' + filter, access));
        if (other.length) return 'SKIPPED' as const;
      }
      const activeRules = z
        .array(rule)
        .parse(
          await read(
            '/rules/branches/' + encodeURIComponent(s.headRef),
            access,
          ),
        );
      if (activeRules.length) return 'SKIPPED' as const;
      const write = await token({ contents: 'write' });
      if (!(await claim())) return 'SKIPPED' as const;
      return deleteUnchangedBranch(s, write);
    },
  };
}
export type GitHubMergeProvider = ReturnType<typeof createGitHubMergeProvider>;

// REST 删除 ref 不支持预期 SHA，使用 git 的服务端比较并删除，避免误删并发提交。
async function deleteUnchangedBranch(s: MergeSubject, credential: string) {
  const directory = await mkdtemp(join(tmpdir(), 'deepauto-pr-cleanup-'));
  const branchName = 'refs/heads/' + s.headRef;
  try {
    const run = (args: string[]) =>
      new Promise<boolean>((resolve) => {
        const child = spawn('git', args, {
          cwd: directory,
          stdio: 'ignore',
          timeout: 20000,
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_TERMINAL_PROMPT: '0',
            GIT_ALLOW_PROTOCOL: 'https',
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: 'http.followRedirects',
            GIT_CONFIG_VALUE_0: 'false',
            GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_1:
              'Authorization: Basic ' +
              Buffer.from('x-access-token:' + credential).toString('base64'),
          },
        });
        child.once('error', () => resolve(false));
        child.once('close', (code) => resolve(code === 0));
      });
    if (!(await run(['init', '--bare', '--quiet']))) return 'SKIPPED' as const;
    return (await run([
      'push',
      '--force-with-lease=' + branchName + ':' + s.headSha,
      'https://github.com/' + s.repository + '.git',
      ':' + branchName,
    ]))
      ? ('SENT' as const)
      : ('UNKNOWN' as const);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}
