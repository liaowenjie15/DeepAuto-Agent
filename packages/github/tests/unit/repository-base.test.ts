import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import type { GitHubFetch } from '../../src/actions';
import { createGitHubRepositoryBaseReader } from '../../src/repository-base';

test('plan baseline reads only the configured repository with contents read permission', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let actualId = 42;
  const request: GitHubFetch = async (url, init) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('/access_tokens'))
      return Response.json({
        token: 'test-token',
        expires_at: '2030-01-01T00:00:00Z',
      });
    if (String(url).endsWith('/branches/main'))
      return Response.json({ name: 'main', commit: { sha: 'a'.repeat(40) } });
    return Response.json({ id: actualId, full_name: 'deepauto/test' });
  };
  const read = createGitHubRepositoryBaseReader(
    {
      appId: '1',
      installationId: '2',
      privateKey: privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString(),
    },
    'deepauto/test',
    '42',
    { fetch: request },
  );
  expect(await read()).toEqual({
    repositoryId: '42',
    ref: 'main',
    sha: 'a'.repeat(40),
  });
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
    repositories: ['test'],
    permissions: { contents: 'read' },
  });
  expect(requests[2]?.url).toBe(
    'https://api.github.com/repos/deepauto/test/branches/main',
  );
  actualId = 43;
  await expect(read()).rejects.toThrow('Repository identity mismatch');
});
