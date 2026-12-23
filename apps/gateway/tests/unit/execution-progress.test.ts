import { expect, test } from 'bun:test';
import { createGatewayApp } from '../../src/app';

test('online progress uses a separate audience and rejects a model or callback token', async () => {
  let audience: string | undefined;
  const gateway = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'test-secret',
    githubWorkspaceId: 'workspace',
    githubBotMention: '@bot',
    executionProgressEnabled: true,
    githubActions: {
      oidcTrustPolicy: {
        audience: 'deepauto-actions',
        repository: 'deepauto/test',
        repositoryId: '42',
        workflowRef:
          'deepauto/test/.github/workflows/deepauto-execute.yml@refs/heads/main',
        ref: 'refs/heads/main',
        eventName: 'workflow_dispatch',
      },
      verifyOidcToken: async (_token, policy) => {
        audience = policy.audience;
        throw new Error('invalid token');
      },
    },
  });
  const response = await gateway.fetch(
    new Request(
      'http://localhost/github/actions/executions/execution/progress',
      {
        method: 'POST',
        headers: { authorization: 'Bearer invalid-model-token' },
        body: '{}',
      },
    ),
  );
  expect(response.status).toBe(401);
  expect(audience).toBe('deepauto-execution-progress-v1');
});
