import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isSafeExecutionSummary } from '@deepauto/contracts';
import { z } from 'zod';
import {
  createGitHubInstallationAccessToken,
  type GitHubAppClientOptions,
  type GitHubAppCredentials,
  type GitHubFetch,
  GitHubRequestError,
} from './actions';
import { getGitHubPullRequestReviewTarget } from './pull-requests';

const shaSchema = z.string().regex(/^[a-f0-9]{40}$/i);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/i);
const repositorySchema = z
  .string()
  .trim()
  .regex(/^[^/\s]+\/[^/\s]+$/, 'Repository must be owner/repository');
const checkoutSchema = z.object({
  checkoutDir: z.string().trim().min(1).refine(isAbsolute),
  baseSha: shaSchema,
  headSha: shaSchema,
});
const reviewCommentSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  startLine: z.number().int().positive().optional(),
  body: z.string().trim().min(1),
});
const publishSchema = z.object({
  repository: repositorySchema,
  pullRequestNumber: z.number().int().positive(),
  expectedBaseRepositoryId: z.string().regex(/^\d+$/),
  expectedBaseSha: shaSchema,
  expectedHeadSha: shaSchema,
  expectedDiffSha256: digestSchema,
  checkoutDir: checkoutSchema.shape.checkoutDir,
  body: z
    .string()
    .trim()
    .min(1)
    .regex(/^<!-- deepauto-pr-review:[a-f0-9]{64} -->\n/),
  event: z.enum(['COMMENT', 'REQUEST_CHANGES']),
  comments: z.array(reviewCommentSchema),
});
const publishedReviewSchema = z.object({
  id: z.number().int().positive(),
  state: z.string().optional(),
  commit_id: shaSchema,
  body: z.string().nullable(),
  user: z.object({ id: z.number().int().positive() }),
});
const reviewPageSchema = z.array(publishedReviewSchema);
const workflowRunsSchema = z.object({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(
    z.object({
      id: z.number().int().positive(),
      path: z.literal('.github/workflows/validate.yml'),
      event: z.literal('pull_request'),
      head_sha: shaSchema,
      pull_requests: z.array(
        z.object({
          number: z.number().int().positive(),
          head: z.object({ sha: shaSchema }),
          base: z.object({ sha: shaSchema }),
        }),
      ),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});
const workflowJobsSchema = z.object({
  total_count: z.number().int().nonnegative(),
  jobs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});

export type GitHubReviewableFile = {
  path: string;
  kind: 'text' | 'binary' | 'submodule';
  rightLineRanges: ReadonlyArray<{ start: number; end: number }>;
};

export type GitHubPullRequestDiff = {
  baseSha: string;
  headSha: string;
  mergeBaseSha: string;
  diff: string;
  diffSha256: string;
  files: GitHubReviewableFile[];
};

export type GitHubPullRequestReviewPublish = z.input<typeof publishSchema>;
export type GitHubCommitCi = {
  status: 'passed' | 'failed' | 'pending' | 'unknown';
  details: string;
};

export async function findPublishedGitHubPullRequestReview(
  accessToken: string,
  input: {
    repository: string;
    pullRequestNumber: number;
    marker: string;
    headSha: string;
    botUserId: string;
    requirePassing?: boolean;
  },
  options: Omit<GitHubAppClientOptions, 'now'> = {},
): Promise<bigint | null> {
  const { repository, pullRequestNumber } = z
    .object({
      repository: repositorySchema,
      pullRequestNumber: z.number().int().positive(),
    })
    .parse(input);
  const headSha = shaSchema.parse(input.headSha);
  const marker = z
    .string()
    .regex(/^<!-- deepauto-pr-review:[a-f0-9]{64} -->$/)
    .parse(input.marker);
  const botUserId = z.string().regex(/^\d+$/).parse(input.botUserId);
  const request = options.fetch ?? fetch;
  for (let page = 1; page <= 100; page += 1) {
    const response = await request(
      `${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${repository}/pulls/${pullRequestNumber}/reviews?per_page=100&page=${page}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${accessToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );
    if (!response.ok)
      throw new GitHubRequestError(
        'pull request review lookup',
        response.status,
        response.statusText,
      );
    const reviews = reviewPageSchema.parse(await response.json());
    const found = reviews.find(
      (review) =>
        String(review.user.id) === botUserId &&
        (!input.requirePassing ||
          review.state === 'COMMENTED' ||
          review.state === 'APPROVED') &&
        review.commit_id === headSha &&
        review.body?.includes(marker),
    );
    if (found) return BigInt(found.id);
    if (reviews.length < 100) return null;
  }
  throw new Error('Review lookup exceeded pagination limit');
}

export async function readGitHubCommitCi(
  accessToken: string,
  input: {
    headBranch?: string;
    repository: string;
    pullRequestNumber: number;
    baseSha: string;
    headSha: string;
  },
  options: Omit<GitHubAppClientOptions, 'now'> = {},
): Promise<GitHubCommitCi> {
  const repository = repositorySchema.parse(input.repository);
  const pullRequestNumber = z
    .number()
    .int()
    .positive()
    .parse(input.pullRequestNumber);
  const baseSha = shaSchema.parse(input.baseSha);
  const headSha = shaSchema.parse(input.headSha);
  const request = options.fetch ?? fetch;
  const baseUrl = `${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${repository}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${accessToken}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let response: Response;
  try {
    response = await request(
      `${baseUrl}/actions/workflows/validate.yml/runs?event=pull_request&per_page=100${input.headBranch ? '&branch=' + encodeURIComponent(input.headBranch) : ''}`,
      { headers },
    );
  } catch {
    return {
      status: 'unknown',
      details: 'Validation workflow runs could not be read for this commit',
    };
  }
  if (!response.ok)
    return {
      status: 'unknown',
      details: 'Validation workflow runs could not be read for this commit',
    };
  let payload: z.infer<typeof workflowRunsSchema>;
  try {
    payload = workflowRunsSchema.parse(await response.json());
  } catch {
    return {
      status: 'unknown',
      details: 'Validation workflow response could not be verified',
    };
  }
  if (payload.total_count > payload.workflow_runs.length)
    return {
      status: 'unknown',
      details: 'Validation workflow runs exceed the first page',
    };
  const matching = payload.workflow_runs.filter((run) =>
    run.pull_requests.some(
      (pr) =>
        pr.number === pullRequestNumber &&
        pr.base.sha === baseSha &&
        pr.head.sha === headSha,
    ),
  );
  if (matching.length === 0)
    return {
      status: 'pending',
      details: 'Validation workflow has not reported for this commit',
    };
  if (matching.length !== 1)
    return {
      status: 'unknown',
      details: 'Validation workflow run is ambiguous for this commit',
    };
  const run = matching[0]!;
  if (run.status !== 'completed')
    return {
      status: 'pending',
      details: 'Validation workflow is still running',
    };
  if (run.conclusion !== 'success')
    return { status: 'failed', details: 'Validation workflow did not succeed' };
  try {
    response = await request(
      `${baseUrl}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
      { headers },
    );
  } catch {
    return {
      status: 'unknown',
      details: 'Validation workflow jobs could not be read',
    };
  }
  if (!response.ok)
    return {
      status: 'unknown',
      details: 'Validation workflow jobs could not be read',
    };
  let jobs: z.infer<typeof workflowJobsSchema>;
  try {
    jobs = workflowJobsSchema.parse(await response.json());
  } catch {
    return {
      status: 'unknown',
      details: 'Validation workflow jobs could not be verified',
    };
  }
  if (jobs.total_count > jobs.jobs.length)
    return {
      status: 'unknown',
      details: 'Validation workflow jobs exceed the first page',
    };
  const required = ['actionlint', 'workflow-boundary', 'validate'].map((name) =>
    jobs.jobs.filter((job) => job.name === name),
  );
  if (required.some((matches) => matches.length !== 1))
    return {
      status: 'unknown',
      details: 'Required Validation workflow jobs are missing or ambiguous',
    };
  if (
    required.some(
      ([job]) => job?.status !== 'completed' || job.conclusion !== 'success',
    )
  )
    return {
      status: 'failed',
      details: 'At least one required Validation workflow job did not succeed',
    };
  return {
    status: 'passed',
    details: 'All required Validation workflow jobs succeeded on this commit',
  };
}

async function git(checkoutDir: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: checkoutDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr?.resume();
    child.once('error', () => reject(new Error('Unable to start local Git')));
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Local Git operation failed with exit code ${code}`));
        return;
      }
      resolve(Buffer.concat(output));
    });
  });
}

function parseRawFiles(
  raw: string,
): Array<{ path: string; submodule: boolean }> {
  const records = raw.split('\0');
  if (records.at(-1) === '') records.pop();
  const files: Array<{ path: string; submodule: boolean }> = [];
  const paths = new Set<string>();
  for (let index = 0; index < records.length; ) {
    const header = records[index++] ?? '';
    const modes = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])/.exec(header);
    const oldPath = records[index++] ?? '';
    const path =
      modes?.[3] === 'R' || modes?.[3] === 'C'
        ? (records[index++] ?? '')
        : oldPath;
    if (!modes || !path || paths.has(path)) {
      throw new Error('Git returned invalid raw diff metadata');
    }
    paths.add(path);
    files.push({
      path,
      submodule: modes[1] === '160000' || modes[2] === '160000',
    });
  }
  return files;
}

function splitDiffByFile(diff: string): string[] {
  const starts = [...diff.matchAll(/^diff --git /gm)].map(
    (match) => match.index,
  );
  const files: string[] = [];
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index];
    if (start === undefined) continue;
    files.push(diff.slice(start, starts[index + 1] ?? diff.length));
  }
  return files;
}

function parseRightLineRanges(
  patch: string,
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
  for (const match of patch.matchAll(hunk)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) ranges.push({ start, end: start + count - 1 });
  }
  return ranges;
}

export async function readGitHubPullRequestDiff(
  input: z.input<typeof checkoutSchema>,
): Promise<GitHubPullRequestDiff> {
  const { checkoutDir, baseSha, headSha } = checkoutSchema.parse(input);
  const mergeBaseSha = (
    await git(checkoutDir, ['merge-base', baseSha, headSha])
  )
    .toString('ascii')
    .trim();
  shaSchema.parse(mergeBaseSha);
  const diffArgs = [
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--no-color',
    '--submodule=short',
    mergeBaseSha,
    headSha,
  ];
  const [diffBytes, rawBytes, lineBytes] = await Promise.all([
    git(checkoutDir, ['diff', '--full-index', ...diffArgs]),
    git(checkoutDir, ['diff', '--raw', '-z', ...diffArgs]),
    git(checkoutDir, ['diff', '--unified=0', ...diffArgs]),
  ]);
  if (diffBytes.length === 0) throw new Error('Pull request diff is empty');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const diff = decoder.decode(diffBytes);
  const rawFiles = parseRawFiles(decoder.decode(rawBytes));
  const fullPatches = splitDiffByFile(diff);
  const linePatches = splitDiffByFile(decoder.decode(lineBytes));
  if (
    rawFiles.length !== fullPatches.length ||
    rawFiles.length !== linePatches.length
  ) {
    throw new Error('Git diff file manifests disagree');
  }

  const files: GitHubReviewableFile[] = [];
  for (let index = 0; index < rawFiles.length; index += 1) {
    const rawFile = rawFiles[index];
    const fullPatch = fullPatches[index];
    const linePatch = linePatches[index];
    if (!rawFile || !fullPatch || !linePatch) {
      throw new Error('Git diff file manifests disagree');
    }
    const kind = rawFile.submodule
      ? 'submodule'
      : /^Binary files .+ differ$/m.test(fullPatch)
        ? 'binary'
        : 'text';
    files.push({
      path: rawFile.path,
      kind,
      rightLineRanges: kind === 'text' ? parseRightLineRanges(linePatch) : [],
    });
  }

  return {
    baseSha,
    headSha,
    mergeBaseSha,
    diff,
    diffSha256: createHash('sha256').update(diffBytes).digest('hex'),
    files,
  };
}

function validateReviewComments(
  comments: z.infer<typeof reviewCommentSchema>[],
  files: GitHubReviewableFile[],
): void {
  const changedFiles = new Map(files.map((file) => [file.path, file]));
  for (const comment of comments) {
    const file = changedFiles.get(comment.path);
    if (!file || file.kind !== 'text') {
      throw new Error('Review comment must refer to a changed text file');
    }
    const range = file.rightLineRanges.find(
      ({ start, end }) =>
        comment.line >= start &&
        comment.line <= end &&
        (comment.startLine === undefined ||
          (comment.startLine >= start && comment.startLine <= comment.line)),
    );
    if (!range) throw new Error('Review comment line is outside the PR diff');
    if (!isSafeExecutionSummary(comment.body)) {
      throw new Error('Review comment contains sensitive material');
    }
  }
}

export async function publishGitHubPullRequestReview(
  accessToken: string,
  input: GitHubPullRequestReviewPublish,
  options: Omit<GitHubAppClientOptions, 'now'> = {},
): Promise<bigint> {
  const parsedToken = z.string().trim().min(1).parse(accessToken);
  const review = publishSchema.parse(input);
  if (!isSafeExecutionSummary(review.body)) {
    throw new Error('Review body contains sensitive material');
  }
  const target = await getGitHubPullRequestReviewTarget(
    parsedToken,
    {
      repository: review.repository,
      pullRequestNumber: review.pullRequestNumber,
    },
    options,
  );
  if (
    target.baseRepositoryId !== review.expectedBaseRepositoryId ||
    target.baseSha !== review.expectedBaseSha ||
    target.headSha !== review.expectedHeadSha ||
    target.headRepositoryId === null
  ) {
    throw new Error('Pull request review target changed or is unavailable');
  }
  const diff = await readGitHubPullRequestDiff({
    checkoutDir: review.checkoutDir,
    baseSha: target.baseSha,
    headSha: target.headSha,
  });
  if (diff.diffSha256 !== review.expectedDiffSha256) {
    throw new Error('Pull request diff changed after review');
  }
  validateReviewComments(review.comments, diff.files);

  const request: GitHubFetch = options.fetch ?? fetch;
  const response = await request(
    `${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${review.repository}/pulls/${review.pullRequestNumber}/reviews`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${parsedToken}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        commit_id: review.expectedHeadSha,
        body: review.body,
        event: review.event,
        comments: review.comments.map((comment) => ({
          path: comment.path,
          line: comment.line,
          side: 'RIGHT',
          body: comment.body,
          ...(comment.startLine === undefined
            ? {}
            : { start_line: comment.startLine, start_side: 'RIGHT' }),
        })),
      }),
    },
  );
  if (!response.ok) {
    throw new GitHubRequestError(
      'pull request review publication',
      response.status,
      response.statusText,
    );
  }
  return BigInt(publishedReviewSchema.parse(await response.json()).id);
}

export function createGitHubAppPullRequestReviewPublisher(
  credentials: GitHubAppCredentials,
  options: GitHubAppClientOptions = {},
): { publish(input: GitHubPullRequestReviewPublish): Promise<bigint> } {
  return {
    async publish(input) {
      const accessToken = await createGitHubInstallationAccessToken(
        credentials,
        input.repository,
        options,
        { pull_requests: 'write' },
      );
      return publishGitHubPullRequestReview(accessToken.token, input, options);
    },
  };
}
