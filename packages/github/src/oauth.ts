import { z } from 'zod';
import {
  createGitHubInstallationAccessToken,
  type GitHubAppClientOptions,
  type GitHubAppCredentials,
  type GitHubFetch,
  GitHubRequestError,
} from './actions';

const githubApiUrl = 'https://api.github.com';
const githubOAuthAuthorizeUrl = 'https://github.com/login/oauth/authorize';
const githubOAuthTokenUrl = 'https://github.com/login/oauth/access_token';

const repositorySchema = z
  .string()
  .trim()
  .regex(/^[^/\s]+\/[^/\s]+$/, 'Repository must be owner/repository');
const repositoryIdSchema = z.string().trim().regex(/^\d+$/);
const githubOAuthProviderOptionsSchema = z.object({
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
  callbackUrl: z.url(),
  allowLoopbackCallback: z.boolean().default(false),
});
const oauthTokenResponseSchema = z.object({
  access_token: z.string().trim().min(1),
  token_type: z.string().trim().min(1),
});
const githubUserSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  login: z.string().trim().min(1),
});
const repositoryIdentitySchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  full_name: z.string().trim().min(1),
});
const repositoryPermissionSchema = z.object({
  permission: z.enum(['admin', 'maintain', 'write', 'triage', 'read', 'none']),
  user: z.object({
    id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
  }),
});

export type GitHubOAuthIdentity = {
  userId: string;
  login: string;
};

export type GitHubOAuthProvider = {
  authorizationUrl(state: string): string;
  completeAuthorization(code: string): Promise<GitHubOAuthIdentity>;
};

export type GitHubRepositoryPermission = 'write' | 'maintain' | 'admin';

export type GitHubRepositoryPermissionReader = {
  read(input: {
    repository: string;
    repositoryId: string;
    githubUserId: string;
    githubLogin: string;
  }): Promise<GitHubRepositoryPermission | null>;
};

// The login locates the collaborator. Only the immutable IDs checked by the
// reader and a current write-capable permission authorize repository work.
export async function hasGitHubCodePermission(
  reader: GitHubRepositoryPermissionReader | undefined,
  input: {
    repository?: string;
    repositoryId?: string;
    githubUserId?: string;
    githubLogin?: string | null;
  },
): Promise<boolean> {
  const { repository, repositoryId, githubUserId, githubLogin } = input;
  if (
    !reader ||
    !repository ||
    !repositoryId ||
    !githubUserId ||
    !githubLogin?.trim()
  )
    return false;
  try {
    const permission = await reader.read({
      repository,
      repositoryId,
      githubUserId,
      githubLogin,
    });
    return (
      permission === 'write' ||
      permission === 'maintain' ||
      permission === 'admin'
    );
  } catch {
    return false;
  }
}

function apiUrl(options: Pick<GitHubAppClientOptions, 'apiUrl'>): string {
  return (options.apiUrl ?? githubApiUrl).replace(/\/$/, '');
}

function requestOptions(accessToken: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${accessToken}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export function createGitHubOAuthProvider(
  configuration: z.input<typeof githubOAuthProviderOptionsSchema>,
  options: { fetch?: GitHubFetch } = {},
): GitHubOAuthProvider {
  const parsed = githubOAuthProviderOptionsSchema.parse(configuration);
  const callbackUrl = new URL(parsed.callbackUrl);
  const hasPublicHttpsCallback = callbackUrl.protocol === 'https:';
  const hasExplicitLoopbackCallback =
    parsed.allowLoopbackCallback &&
    callbackUrl.protocol === 'http:' &&
    callbackUrl.hostname === '127.0.0.1';
  if (!hasPublicHttpsCallback && !hasExplicitLoopbackCallback) {
    throw new Error('GitHub OAuth callback must use HTTPS');
  }
  const request = options.fetch ?? fetch;

  return {
    authorizationUrl(state) {
      const parsedState = z.string().trim().min(43).max(128).parse(state);
      const url = new URL(githubOAuthAuthorizeUrl);
      url.searchParams.set('client_id', parsed.clientId);
      url.searchParams.set('redirect_uri', parsed.callbackUrl);
      url.searchParams.set('state', parsedState);
      // Deliberately omit scope: OAuth proves identity only and is never an execution credential.
      return url.toString();
    },
    async completeAuthorization(code) {
      const parsedCode = z.string().trim().min(1).max(256).parse(code);
      const tokenResponse = await request(githubOAuthTokenUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: parsed.clientId,
          client_secret: parsed.clientSecret,
          code: parsedCode,
          redirect_uri: parsed.callbackUrl,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokenResponse.ok) {
        throw new GitHubRequestError(
          'OAuth code exchange',
          tokenResponse.status,
          tokenResponse.statusText,
        );
      }
      const token = oauthTokenResponseSchema.parse(await tokenResponse.json());
      const identityResponse = await request(`${githubApiUrl}/user`, {
        headers: requestOptions(token.access_token),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!identityResponse.ok) {
        throw new GitHubRequestError(
          'OAuth identity lookup',
          identityResponse.status,
          identityResponse.statusText,
        );
      }
      const identity = githubUserSchema.parse(await identityResponse.json());
      return { userId: String(identity.id), login: identity.login };
    },
  };
}

export async function getGitHubRepositoryPermission(
  accessToken: string,
  input: {
    repository: string;
    repositoryId: string;
    githubUserId: string;
    githubLogin: string;
  },
  options: Pick<GitHubAppClientOptions, 'fetch' | 'apiUrl'> = {},
): Promise<GitHubRepositoryPermission | null> {
  const token = z.string().trim().min(1).parse(accessToken);
  const repository = repositorySchema.parse(input.repository);
  const repositoryId = repositoryIdSchema.parse(input.repositoryId);
  const githubUserId = repositoryIdSchema.parse(input.githubUserId);
  const githubLogin = z.string().trim().min(1).parse(input.githubLogin);
  const request = options.fetch ?? fetch;

  const metadata = await request(`${apiUrl(options)}/repos/${repository}`, {
    headers: requestOptions(token),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!metadata.ok) {
    throw new GitHubRequestError(
      'repository identity lookup',
      metadata.status,
      metadata.statusText,
    );
  }
  const identity = repositoryIdentitySchema.parse(await metadata.json());
  if (
    String(identity.id) !== repositoryId ||
    identity.full_name !== repository
  ) {
    return null;
  }

  const permission = await request(
    `${apiUrl(options)}/repos/${repository}/collaborators/${encodeURIComponent(githubLogin)}/permission`,
    {
      headers: requestOptions(token),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (permission.status === 404) return null;
  if (!permission.ok) {
    throw new GitHubRequestError(
      'repository permission lookup',
      permission.status,
      permission.statusText,
    );
  }
  const collaborator = repositoryPermissionSchema.parse(
    await permission.json(),
  );
  if (String(collaborator.user.id) !== githubUserId) return null;
  const value = collaborator.permission;
  return value === 'write' || value === 'maintain' || value === 'admin'
    ? value
    : null;
}

export function createGitHubAppRepositoryPermissionReader(
  credentials: GitHubAppCredentials,
  options: GitHubAppClientOptions = {},
): GitHubRepositoryPermissionReader {
  return {
    async read(input) {
      const repository = repositorySchema.parse(input.repository);
      const token = await createGitHubInstallationAccessToken(
        credentials,
        repository,
        options,
        { contents: 'read' },
      );
      return getGitHubRepositoryPermission(token.token, input, options);
    },
  };
}
