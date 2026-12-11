import { z } from 'zod';
import {
  createGitHubInstallationAccessToken,
  type GitHubAppClientOptions,
  type GitHubAppCredentials,
} from './actions';

// Metadata only. The repository and branch are captured from server settings,
// never accepted from a conversation or model.
export function createGitHubRepositoryBaseReader(
  credentials: GitHubAppCredentials,
  repository: string,
  repositoryId: string,
  options: GitHubAppClientOptions = {},
) {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !/^\d+$/.test(repositoryId)
  )
    throw new Error('Repository base configuration is invalid');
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
      { contents: 'read' },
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
    if (!metadata.ok) throw new Error('Repository identity lookup unavailable');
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
      `${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${repository}/branches/main`,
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
    if (!response.ok) throw new Error('Repository base lookup unavailable');
    const branch = z
      .object({
        name: z.literal('main'),
        commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }),
      })
      .parse(await response.json());
    return { repositoryId, ref: branch.name, sha: branch.commit.sha };
  };
}
