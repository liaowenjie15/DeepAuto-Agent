import { expect, test } from 'bun:test';
import { parseGatewayConfiguration } from './gateway-bootstrap';

const baseEnvironment = {
  DATABASE_URL: 'postgresql://deepauto:deepauto_local@localhost:5432/deepauto',
  GITHUB_WEBHOOK_SECRET: 'a'.repeat(48),
  GITHUB_WORKSPACE_ID: 'deepauto-local-pilot',
  GITHUB_BOT_MENTION: '@deepauto',
};

test('keeps the pilot paused when execution configuration is absent', () => {
  const configuration = parseGatewayConfiguration(baseEnvironment);

  expect(configuration.host).toBe('127.0.0.1');
  expect(configuration.port).toBe(3000);
  expect(configuration.appConfiguration.pilotAdmission).toEqual({
    enabled: false,
  });
  expect(configuration.appConfiguration.githubActions).toBeUndefined();
  expect(configuration.appConfiguration.codexProxy).toBeUndefined();
});

test('rejects enabling the pilot without its complete execution boundary', () => {
  expect(() =>
    parseGatewayConfiguration({
      ...baseEnvironment,
      DEEPAUTO_PILOT_ENABLED: 'true',
    }),
  ).toThrow('Gateway configuration is invalid');
});

test('rejects partially configured GitHub App credentials', () => {
  expect(() =>
    parseGatewayConfiguration({
      ...baseEnvironment,
      GITHUB_APP_ID: '123',
    }),
  ).toThrow('Gateway configuration is invalid');
});

test('rejects a partial GitHub Actions OIDC trust policy', () => {
  expect(() =>
    parseGatewayConfiguration({
      ...baseEnvironment,
      DEEPAUTO_ACTIONS_OIDC_AUDIENCE: 'deepauto-actions',
      DEEPAUTO_ACTIONS_OIDC_REPOSITORY: 'liaowenjie15/DeepAuto-Agent',
    }),
  ).toThrow('Gateway configuration is invalid');
});

test('requires the immutable repository ID in the GitHub Actions OIDC policy', () => {
  const configuration = parseGatewayConfiguration({
    ...baseEnvironment,
    DEEPAUTO_ACTIONS_OIDC_AUDIENCE: 'deepauto-actions',
    DEEPAUTO_ACTIONS_OIDC_REPOSITORY: 'liaowenjie15/DeepAuto-Agent',
    DEEPAUTO_ACTIONS_OIDC_REPOSITORY_ID: '1423344804',
    DEEPAUTO_ACTIONS_OIDC_WORKFLOW_REF:
      'liaowenjie15/DeepAuto-Agent/.github/workflows/deepauto-execute.yml@refs/heads/main',
    DEEPAUTO_ACTIONS_OIDC_REF: 'refs/heads/main',
    DEEPAUTO_ACTIONS_OIDC_EVENT_NAME: 'workflow_dispatch',
  });

  expect(configuration.appConfiguration.githubActions?.oidcTrustPolicy).toEqual(
    {
      audience: 'deepauto-actions',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      workflowRef:
        'liaowenjie15/DeepAuto-Agent/.github/workflows/deepauto-execute.yml@refs/heads/main',
      ref: 'refs/heads/main',
      eventName: 'workflow_dispatch',
    },
  );
});

test('requires Redis when Feishu message ingress is configured', () => {
  expect(() =>
    parseGatewayConfiguration({
      ...baseEnvironment,
      LARK_APP_ID: 'cli_test_app',
      LARK_APP_SECRET: 'test-secret',
      LARK_TENANT_KEY: 'tenant_test',
      LARK_BOT_OPEN_ID: 'ou_bot',
      LARK_WORKSPACE_ID: 'workspace-1',
      LARK_OAUTH_REDIRECT_URI: 'https://example.test/callback',
      LARK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
    }),
  ).toThrow('Gateway configuration is invalid');
});

test('binds Feishu ingress to a validated Redis lease URL', () => {
  const configuration = parseGatewayConfiguration({
    ...baseEnvironment,
    REDIS_URL: 'redis://localhost:6379',
    LARK_APP_ID: 'cli_test_app',
    LARK_APP_SECRET: 'test-secret',
    LARK_TENANT_KEY: 'tenant_test',
    LARK_BOT_OPEN_ID: 'ou_bot',
    LARK_WORKSPACE_ID: 'workspace-1',
    LARK_OAUTH_REDIRECT_URI: 'http://localhost:3000/callback',
    LARK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
  });

  expect(configuration.lark?.redisUrl).toBe('redis://localhost:6379');
});

const githubAutomationEnvironment = {
  ...baseEnvironment,
  GITHUB_BOT_USER_ID: '12345',
  GITHUB_BOT_LOGIN: 'deepauto-bot',
  GITHUB_APP_ID: '123',
  GITHUB_APP_INSTALLATION_ID: '456',
  GITHUB_APP_PRIVATE_KEY: 'test-private-key',
  DEEPAUTO_GITHUB_REPOSITORY: 'liaowenjie15/DeepAuto-Agent',
  DEEPAUTO_GITHUB_REPOSITORY_ID: '1423344804',
  DEEPAUTO_GITHUB_AUTOMATION_ENABLED: 'true',
  DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY: 'liaowenjie15/DeepAuto-Agent',
  DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY_ID: '1423344804',
  GITHUB_OAUTH_CLIENT_ID: 'github-client-id',
  GITHUB_OAUTH_CLIENT_SECRET: 'github-client-secret',
  GITHUB_OAUTH_CALLBACK_URL: 'https://deepauto.example/github/oauth/callback',
};

test('keeps GitHub PR automation disabled unless explicitly enabled', () => {
  const configuration = parseGatewayConfiguration(baseEnvironment);

  expect(configuration.githubAutomation).toBeUndefined();
});

test('rejects enabled GitHub PR automation without its complete OAuth and Bot boundary', () => {
  expect(() =>
    parseGatewayConfiguration({
      ...baseEnvironment,
      DEEPAUTO_GITHUB_AUTOMATION_ENABLED: 'true',
    }),
  ).toThrow('Gateway GitHub automation configuration is invalid');
});

test('accepts the first-phase GitHub automation repository and public OAuth callback', () => {
  const configuration = parseGatewayConfiguration(githubAutomationEnvironment);

  expect(configuration.githubAutomation).toEqual({
    repository: 'liaowenjie15/DeepAuto-Agent',
    repositoryId: '1423344804',
    oauth: {
      clientId: 'github-client-id',
      clientSecret: 'github-client-secret',
      callbackUrl: 'https://deepauto.example/github/oauth/callback',
    },
  });
});

test('rejects an automation target outside the first-phase repository', () => {
  expect(() =>
    parseGatewayConfiguration({
      ...githubAutomationEnvironment,
      DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY: 'someone-else/other-repository',
    }),
  ).toThrow('Gateway GitHub automation configuration is invalid');
});

test('rejects an automation repository ID outside the first-phase repository', () => {
  expect(() =>
    parseGatewayConfiguration({
      ...githubAutomationEnvironment,
      DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY_ID: '1423344805',
    }),
  ).toThrow('Gateway GitHub automation configuration is invalid');
});

test('accepts an explicitly enabled loopback callback pinned to the Gateway port', () => {
  const configuration = parseGatewayConfiguration({
    ...githubAutomationEnvironment,
    DEEPAUTO_GATEWAY_PORT: '7681',
    DEEPAUTO_GITHUB_OAUTH_LOOPBACK_ENABLED: 'true',
    GITHUB_OAUTH_CALLBACK_URL: 'http://127.0.0.1:7681/github/oauth/callback',
  });

  expect(configuration.githubAutomation?.oauth.callbackUrl).toBe(
    'http://127.0.0.1:7681/github/oauth/callback',
  );
});

test('rejects a local, unpinned, or non-HTTPS GitHub OAuth callback', () => {
  for (const callbackUrl of [
    'http://localhost/github/oauth/callback',
    'http://127.0.0.1:3000/github/oauth/callback',
    'https://deepauto.example/callback',
    'https://deepauto.example/github/oauth/callback?next=/unexpected',
  ]) {
    expect(() =>
      parseGatewayConfiguration({
        ...githubAutomationEnvironment,
        GITHUB_OAUTH_CALLBACK_URL: callbackUrl,
      }),
    ).toThrow('Gateway GitHub automation configuration is invalid');
  }
});

test('rejects unsafe or non-exact loopback GitHub OAuth callbacks', () => {
  for (const callbackUrl of [
    'http://localhost:7681/github/oauth/callback',
    'https://127.0.0.1:7681/github/oauth/callback',
    'http://127.0.0.1:3000/github/oauth/callback',
    'http://127.0.0.1:7681/github/oauth/callback/extra',
    'http://127.0.0.1:7681/github/oauth/callback?next=/unexpected',
    'http://user:password@127.0.0.1:7681/github/oauth/callback',
  ]) {
    expect(() =>
      parseGatewayConfiguration({
        ...githubAutomationEnvironment,
        DEEPAUTO_GATEWAY_PORT: '7681',
        DEEPAUTO_GITHUB_OAUTH_LOOPBACK_ENABLED: 'true',
        GITHUB_OAUTH_CALLBACK_URL: callbackUrl,
      }),
    ).toThrow('Gateway GitHub automation configuration is invalid');
  }
});
