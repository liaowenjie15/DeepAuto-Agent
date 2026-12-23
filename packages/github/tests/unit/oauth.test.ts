import { expect, test } from 'bun:test';
import type { GitHubFetch } from '../../src/actions';
import {
  createGitHubOAuthProvider,
  getGitHubRepositoryPermission,
} from '../../src/oauth';

test('GitHub OAuth identity binding URL has no requested scope', () => {
  const provider = createGitHubOAuthProvider({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    callbackUrl: 'https://gateway.example.com/github/oauth/callback',
  });

  const url = new URL(provider.authorizationUrl('s'.repeat(43)));
  expect(url.origin + url.pathname).toBe(
    'https://github.com/login/oauth/authorize',
  );
  expect(url.searchParams.get('client_id')).toBe('client-id');
  expect(url.searchParams.get('redirect_uri')).toBe(
    'https://gateway.example.com/github/oauth/callback',
  );
  expect(url.searchParams.get('scope')).toBeNull();
});

test('GitHub OAuth permits a loopback callback only with an explicit opt-in', () => {
  expect(() =>
    createGitHubOAuthProvider({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      callbackUrl: 'http://127.0.0.1:7681/github/oauth/callback',
    }),
  ).toThrow('GitHub OAuth callback must use HTTPS');

  const provider = createGitHubOAuthProvider({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    callbackUrl: 'http://127.0.0.1:7681/github/oauth/callback',
    allowLoopbackCallback: true,
  });

  expect(
    new URL(provider.authorizationUrl('s'.repeat(43))).searchParams.get(
      'redirect_uri',
    ),
  ).toBe('http://127.0.0.1:7681/github/oauth/callback');
});

test('GitHub OAuth exchanges the code only to read a numeric identity', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const request: GitHubFetch = async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('/access_token')) {
      return Response.json({
        access_token: 'oauth-secret',
        token_type: 'bearer',
      });
    }
    return Response.json({ id: 42, login: 'octocat' });
  };
  const provider = createGitHubOAuthProvider(
    {
      clientId: 'client-id',
      clientSecret: 'client-secret',
      callbackUrl: 'https://gateway.example.com/github/oauth/callback',
    },
    { fetch: request },
  );

  await expect(provider.completeAuthorization('code')).resolves.toEqual({
    userId: '42',
    login: 'octocat',
  });
  expect(requests).toHaveLength(2);
  expect(requests[0]?.init?.body?.toString()).toContain(
    'client_secret=client-secret',
  );
  expect(requests[1]).toMatchObject({
    url: 'https://api.github.com/user',
    init: { headers: { Authorization: 'Bearer oauth-secret' } },
  });
});

test('repository permission checks immutable repository identity and only admits write roles', async () => {
  const requests: string[] = [];
  const request: GitHubFetch = async (url) => {
    requests.push(String(url));
    if (String(url).endsWith('/repos/liaowenjie15/DeepAuto-Agent')) {
      return Response.json({
        id: 1423344804,
        full_name: 'liaowenjie15/DeepAuto-Agent',
      });
    }
    return Response.json({
      permission: 'maintain',
      user: { id: 42 },
    });
  };

  await expect(
    getGitHubRepositoryPermission(
      'app-token',
      {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        githubUserId: '42',
        githubLogin: 'octocat',
      },
      { fetch: request },
    ),
  ).resolves.toBe('maintain');
  expect(requests[1]).toContain('/collaborators/octocat/permission');

  await expect(
    getGitHubRepositoryPermission(
      'app-token',
      {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '999',
        githubUserId: '42',
        githubLogin: 'octocat',
      },
      { fetch: request },
    ),
  ).resolves.toBeNull();
});

test('repository permission rejects a collaborator whose numeric identity differs', async () => {
  const request: GitHubFetch = async (url) =>
    String(url).endsWith('/repos/liaowenjie15/DeepAuto-Agent')
      ? Response.json({
          id: 1423344804,
          full_name: 'liaowenjie15/DeepAuto-Agent',
        })
      : Response.json({
          permission: 'write',
          user: { id: 99 },
        });

  await expect(
    getGitHubRepositoryPermission(
      'app-token',
      {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        githubUserId: '42',
        githubLogin: 'octocat',
      },
      { fetch: request },
    ),
  ).resolves.toBeNull();
});

test('repository permission denies read and unavailable collaborators', async () => {
  const readPermission: GitHubFetch = async (url) =>
    String(url).endsWith('/repos/liaowenjie15/DeepAuto-Agent')
      ? Response.json({
          id: 1423344804,
          full_name: 'liaowenjie15/DeepAuto-Agent',
        })
      : Response.json({
          permission: 'read',
          user: { id: 42 },
        });
  await expect(
    getGitHubRepositoryPermission(
      'app-token',
      {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        githubUserId: '42',
        githubLogin: 'octocat',
      },
      { fetch: readPermission },
    ),
  ).resolves.toBeNull();
});
