import { createPrivateKey } from 'node:crypto';
import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

const githubApiUrl = 'https://api.github.com';

const repositorySchema = z
  .string()
  .trim()
  .regex(/^[^/\s]+\/[^/\s]+$/, 'Repository must be owner/repository');

const appCredentialsSchema = z.object({
  appId: z.string().trim().min(1),
  installationId: z.string().trim().min(1),
  privateKey: z.string().trim().min(1),
});

const installationPermissionsSchema = z
  .object({
    actions: z.enum(['read', 'write']),
    administration: z.literal('read'),
    contents: z.enum(['read', 'write']),
    issues: z.enum(['read', 'write']),
    checks: z.enum(['read', 'write']),
    pull_requests: z.enum(['read', 'write']),
  })
  .partial();

const installationTokenResponseSchema = z.object({
  token: z.string().trim().min(1),
  expires_at: z.iso.datetime(),
});

const workflowDispatchSchema = z.object({
  repository: repositorySchema,
  workflow: z.string().trim().min(1),
  ref: z.string().trim().min(1),
  inputs: z.record(z.string(), z.string()).default({}),
});

const workflowRunCancellationSchema = z.object({
  repository: repositorySchema,
  runId: z.number().int().positive(),
});

const workflowRunLookupSchema = workflowRunCancellationSchema.extend({
  runAttempt: z.number().int().positive().optional(),
});

const workflowRunSchema = z.object({
  id: z.number().int().positive(),
  status: z.string().trim().min(1),
  conclusion: z.string().trim().min(1).nullable(),
  display_title: z.string().min(1),
  html_url: z.url(),
  run_attempt: z.number().int().positive().optional(),
});

const runAttemptLookup = workflowRunLookupSchema.required().extend({
  repository: repositorySchema.regex(/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/),
});
const jobStep = z.object({
  number: z.number().int().positive(),
  name: z.string().min(1).max(1024),
  status: z.enum(['queued', 'in_progress', 'completed']),
  conclusion: z.string().nullable(),
});
const attemptJobs = z.object({
  total_count: z.number().int().nonnegative(),
  jobs: z
    .array(
      z.object({
        id: z.number().int().positive(),
        run_id: z.number().int().positive(),
        run_attempt: z.number().int().positive(),
        name: z.string().min(1).max(1024),
        status: z.enum([
          'queued',
          'in_progress',
          'completed',
          'waiting',
          'requested',
          'pending',
        ]),
        conclusion: z.string().nullable(),
        steps: z.array(jobStep).max(256).optional(),
      }),
    )
    .max(100),
});

export type GitHubWorkflowJob = z.infer<typeof attemptJobs>['jobs'][number];

export type GitHubAppCredentials = z.infer<typeof appCredentialsSchema>;
export type GitHubAppInstallationPermissions = z.input<
  typeof installationPermissionsSchema
>;
export type GitHubWorkflowDispatch = z.input<typeof workflowDispatchSchema>;
export type GitHubWorkflowRunCancellation = z.input<
  typeof workflowRunCancellationSchema
>;
type GitHubWorkflowRunLookup = z.input<typeof workflowRunLookupSchema>;
export type GitHubWorkflowRun = {
  id: number;
  status: string;
  conclusion: string | null;
  url: string;
  displayTitle?: string;
  runAttempt?: number;
};

export type GitHubFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type GitHubInstallationAccessToken = {
  token: string;
  expiresAt: Date;
};

export type GitHubAppClientOptions = {
  fetch?: GitHubFetch;
  now?: () => Date;
  apiUrl?: string;
};

export type GitHubWorkflowDispatcher = {
  dispatch(input: GitHubWorkflowDispatch): Promise<void>;
};

export type GitHubWorkflowController = GitHubWorkflowDispatcher & {
  getRun(input: GitHubWorkflowRunLookup): Promise<GitHubWorkflowRun>;
  cancelRun(
    input: GitHubWorkflowRunCancellation,
    expected: { runAttempt: number; displayTitle: string },
    assertCanSend?: () => Promise<void>,
  ): Promise<void>;
};

export class GitHubRequestError extends Error {
  override readonly name = 'GitHubRequestError';

  constructor(
    readonly operation: string,
    readonly status: number,
    statusText: string,
  ) {
    super(`GitHub ${operation} failed with HTTP ${status} ${statusText}`);
  }
}

function toPkcs8PrivateKey(privateKey: string): string {
  return createPrivateKey(privateKey)
    .export({ format: 'pem', type: 'pkcs8' })
    .toString();
}

export function isRetryableGitHubRequestError(error: unknown): boolean {
  return (
    error instanceof GitHubRequestError &&
    (error.status === 408 || error.status === 429 || error.status >= 500)
  );
}

function apiUrl(options: GitHubAppClientOptions): string {
  return (options.apiUrl ?? githubApiUrl).replace(/\/$/, '');
}

function failGitHubRequest(response: Response, operation: string): Error {
  return new GitHubRequestError(
    operation,
    response.status,
    response.statusText,
  );
}

export async function createGitHubAppJwt(
  credentials: GitHubAppCredentials,
  options: Pick<GitHubAppClientOptions, 'now'> = {},
): Promise<string> {
  const parsed = appCredentialsSchema.parse(credentials);
  const now = Math.floor((options.now?.() ?? new Date()).getTime() / 1_000);
  const privateKey = await importPKCS8(
    toPkcs8PrivateKey(parsed.privateKey),
    'RS256',
  );

  return new SignJWT()
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(parsed.appId)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 9 * 60)
    .sign(privateKey);
}

export async function createGitHubInstallationAccessToken(
  credentials: GitHubAppCredentials,
  repository: string,
  options: GitHubAppClientOptions = {},
  permissions: GitHubAppInstallationPermissions = {
    actions: 'write',
    contents: 'write',
    pull_requests: 'write',
  },
): Promise<GitHubInstallationAccessToken> {
  const parsedCredentials = appCredentialsSchema.parse(credentials);
  const parsedRepository = repositorySchema.parse(repository);
  const parsedPermissions = installationPermissionsSchema.parse(permissions);
  const request = options.fetch ?? fetch;
  const jwt = await createGitHubAppJwt(parsedCredentials, options);
  const response = await request(
    `${apiUrl(options)}/app/installations/${parsedCredentials.installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        repositories: [parsedRepository.split('/')[1]],
        permissions: parsedPermissions,
      }),
    },
  );
  if (!response.ok) {
    throw failGitHubRequest(response, 'installation token request');
  }

  const payload = installationTokenResponseSchema.parse(await response.json());
  return { token: payload.token, expiresAt: new Date(payload.expires_at) };
}

export async function dispatchGitHubWorkflow(
  accessToken: string,
  dispatch: GitHubWorkflowDispatch,
  options: Omit<GitHubAppClientOptions, 'now'> = {},
): Promise<void> {
  const parsedToken = z.string().trim().min(1).parse(accessToken);
  const parsedDispatch = workflowDispatchSchema.parse(dispatch);
  const request = options.fetch ?? fetch;
  const response = await request(
    `${apiUrl(options)}/repos/${parsedDispatch.repository}/actions/workflows/${encodeURIComponent(parsedDispatch.workflow)}/dispatches`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${parsedToken}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({
        ref: parsedDispatch.ref,
        inputs: parsedDispatch.inputs,
      }),
    },
  );
  if (!response.ok) throw failGitHubRequest(response, 'workflow dispatch');
}

export async function getGitHubWorkflowRun(
  accessToken: string,
  lookup: GitHubWorkflowRunLookup,
  options: Omit<GitHubAppClientOptions, 'now'> = {},
): Promise<GitHubWorkflowRun> {
  const parsedToken = z.string().trim().min(1).parse(accessToken);
  const parsedLookup = workflowRunLookupSchema.parse(lookup);
  const attemptPath = parsedLookup.runAttempt
    ? `/attempts/${parsedLookup.runAttempt}`
    : '';
  const request = options.fetch ?? fetch;
  const response = await request(
    `${apiUrl(options)}/repos/${parsedLookup.repository}/actions/runs/${parsedLookup.runId}${attemptPath}`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${parsedToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  );
  if (!response.ok) throw failGitHubRequest(response, 'workflow run lookup');

  const workflowRun = workflowRunSchema.parse(await response.json());
  if (
    workflowRun.id !== parsedLookup.runId ||
    (parsedLookup.runAttempt !== undefined &&
      workflowRun.run_attempt !== parsedLookup.runAttempt)
  ) {
    throw new Error('GitHub workflow run attempt identity mismatch');
  }
  return {
    id: workflowRun.id,
    status: workflowRun.status,
    conclusion: workflowRun.conclusion,
    url: workflowRun.html_url,
    displayTitle: workflowRun.display_title,
    ...(workflowRun.run_attempt === undefined
      ? {}
      : { runAttempt: workflowRun.run_attempt }),
  };
}

// 调查仅允许读取已绑定的具体轮次。重跑之后 latest 可能属于另一轮。
export function createGitHubAppRunJobsReader(
  credentials: GitHubAppCredentials,
  options: GitHubAppClientOptions = {},
) {
  return async (
    input: z.input<typeof runAttemptLookup>,
  ): Promise<GitHubWorkflowJob[]> => {
    const { repository, runId, runAttempt } = runAttemptLookup.parse(input);
    const access = await createGitHubInstallationAccessToken(
      credentials,
      repository,
      options,
      { actions: 'read' },
    );
    const request = options.fetch ?? fetch;
    const response = await request(
      `${apiUrl(options)}/repos/${repository}/actions/runs/${runId}/attempts/${runAttempt}/jobs?per_page=100`,
      {
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${access.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );
    if (!response.ok)
      throw failGitHubRequest(response, 'workflow attempt jobs');
    const { jobs, total_count } = attemptJobs.parse(await response.json());
    // 三个受控工作流均在一页内。不能把截断的响应或重复编号视作完整证据。
    if (
      total_count !== jobs.length ||
      new Set(jobs.map((job) => job.id)).size !== jobs.length ||
      jobs.some(
        (job) =>
          job.run_id !== runId ||
          job.run_attempt !== runAttempt ||
          (job.steps &&
            new Set(job.steps.map((step) => step.number)).size !==
              job.steps.length),
      )
    )
      throw new Error('Workflow attempt jobs could not be verified');
    return jobs;
  };
}

export async function cancelGitHubWorkflowRun(
  accessToken: string,
  cancellation: GitHubWorkflowRunCancellation,
  options: Omit<GitHubAppClientOptions, 'now'> = {},
): Promise<void> {
  const parsedToken = z.string().trim().min(1).parse(accessToken);
  const parsedCancellation = workflowRunCancellationSchema.parse(cancellation);
  const request = options.fetch ?? fetch;
  const response = await request(
    `${apiUrl(options)}/repos/${parsedCancellation.repository}/actions/runs/${parsedCancellation.runId}/cancel`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${parsedToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  );
  if (!response.ok)
    throw failGitHubRequest(response, 'workflow run cancellation');
}

export function createGitHubAppWorkflowDispatcher(
  credentials: GitHubAppCredentials,
  options: GitHubAppClientOptions = {},
): GitHubWorkflowController {
  return createGitHubAppWorkflowController(credentials, options);
}

export function createGitHubAppWorkflowController(
  credentials: GitHubAppCredentials,
  options: GitHubAppClientOptions = {},
): GitHubWorkflowController {
  return {
    async dispatch(input) {
      const accessToken = await createGitHubInstallationAccessToken(
        credentials,
        input.repository,
        options,
        { actions: 'write' },
      );
      await dispatchGitHubWorkflow(accessToken.token, input, options);
    },
    async getRun(input) {
      const accessToken = await createGitHubInstallationAccessToken(
        credentials,
        input.repository,
        options,
        { actions: 'read' },
      );
      return getGitHubWorkflowRun(accessToken.token, input, options);
    },
    async cancelRun(input, expected, assertCanSend) {
      if (
        !expected ||
        !Number.isSafeInteger(expected.runAttempt) ||
        expected.runAttempt <= 0 ||
        !expected.displayTitle
      )
        throw new Error('GitHub workflow run identity mismatch');
      const accessToken = await createGitHubInstallationAccessToken(
        credentials,
        input.repository,
        options,
        { actions: 'write' },
      );
      // GitHub exposes only a whole-Run cancel. Check the latest attempt
      // after taking the write token, then validate local ownership last.
      const latest = await getGitHubWorkflowRun(
        accessToken.token,
        { repository: input.repository, runId: input.runId },
        options,
      );
      if (
        latest.runAttempt !== expected.runAttempt ||
        latest.displayTitle !== expected.displayTitle ||
        (latest.status !== 'queued' && latest.status !== 'in_progress')
      )
        throw new Error('GitHub workflow run identity mismatch');
      if (assertCanSend) await assertCanSend();
      await cancelGitHubWorkflowRun(accessToken.token, input, options);
    },
  };
}

export function createGitHubRepositoryLatestPullRequestReader(
  credentials: GitHubAppCredentials,
  repository: string,
  repositoryId: string,
  options: GitHubAppClientOptions = {},
) {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !/^\d+$/.test(repositoryId)
  )
    throw new Error('Repository identity is invalid');
  return async () => {
    const token = await createGitHubInstallationAccessToken(
      credentials,
      repository,
      {
        ...options,
        fetch: (url, init) =>
          (options.fetch ?? fetch)(url, {
            ...init,
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          }),
      },
      { pull_requests: 'read' },
    );
    const metadata = await (options.fetch ?? fetch)(
      `${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${repository}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!metadata.ok) throw new Error('Repository identity unavailable');
    const identity = z
      .object({
        id: z.union([z.string(), z.number().int().positive()]),
        full_name: z.string(),
      })
      .parse(await metadata.json());
    if (
      String(identity.id) !== repositoryId ||
      identity.full_name !== repository
    )
      throw new Error('Repository identity mismatch');
    const response = await (options.fetch ?? fetch)(
      `${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${repository}/pulls?state=all&sort=created&direction=desc&per_page=1`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error('Repository pull request lookup unavailable');
    const rows = z
      .array(
        z.object({ number: z.number().int().positive(), html_url: z.url() }),
      )
      .max(1)
      .parse(await response.json());
    const item = rows[0];
    if (
      item &&
      item.html_url !== `https://github.com/${repository}/pull/${item.number}`
    )
      throw new Error('Repository pull request URL mismatch');
    return item ? { number: item.number, url: item.html_url } : null;
  };
}
