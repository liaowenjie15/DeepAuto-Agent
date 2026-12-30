import { expect, test } from 'bun:test';
import { parseGatewayConfiguration } from '../../src/gateway-bootstrap';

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

const localSmoke = {
  ...baseEnvironment,
  DEEPAUTO_GATEWAY_PORT: '7681',
  DEEPAUTO_ACTIONS_INGRESS_PORT: '7682',
  DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: 'synthetic-workspace',
  DEEPAUTO_CODEX_SMOKE_GATEWAY_URL: 'https://gateway.example.test/',
  DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL: 'https://model.example.test/responses',
  DEEPAUTO_CODEX_UPSTREAM_API_KEY: 'fixture',
  DEEPAUTO_CODEX_MODEL: 'fixture',
  DEEPAUTO_CODEX_SESSION_TOKEN_SECRET: 's'.repeat(48),
};

const localFeishu = {
  ...localSmoke,
  DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: undefined,
  DEEPAUTO_CODEX_SMOKE_GATEWAY_URL: undefined,
  DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: 'https://gateway.example.test',
  REDIS_URL: 'redis://127.0.0.1',
  LARK_APP_ID: 'app',
  LARK_APP_SECRET: 'fixture',
  LARK_TENANT_KEY: 'tenant',
  LARK_WORKSPACE_ID: 'synthetic-workspace',
  LARK_BOT_OPEN_ID: 'bot',
  LARK_OAUTH_REDIRECT_URI: 'http://127.0.0.1:7681/callback',
  LARK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
  LARK_ALLOWED_GROUP_CHAT_IDS: 'authorized',
};

test('A01–A03 keep legacy hosts, and require distinct native loopback ports and a Codex scope', () => {
  const legacy = parseGatewayConfiguration({
    ...baseEnvironment,
    DEEPAUTO_GATEWAY_HOST: '0.0.0.0',
  });
  expect(legacy.host).toBe('0.0.0.0');
  expect(legacy.actionsIngressPort).toBeUndefined();
  const configured = parseGatewayConfiguration(localSmoke);
  expect(configured.port).toBe(7681);
  expect(configured.actionsIngressPort).toBe(7682);
  expect(configured.lark).toBeUndefined();
  for (const port of ['', '0', '-2', '1.2', '1e3', '65536', '7681']) {
    expect(() =>
      parseGatewayConfiguration({
        ...localSmoke,
        DEEPAUTO_ACTIONS_INGRESS_PORT: port,
      }),
    ).toThrow('Gateway Actions ingress configuration is invalid');
  }
  for (const invalid of [
    { ...baseEnvironment, DEEPAUTO_ACTIONS_INGRESS_PORT: '7682' },
    { ...localSmoke, DEEPAUTO_GATEWAY_HOST: '0.0.0.0' },
    { ...localSmoke, DEEPAUTO_CODEX_SESSION_TOKEN_SECRET: 'short' },
    {
      ...localSmoke,
      DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL: 'http://model.invalid',
    },
  ])
    expect(() => parseGatewayConfiguration(invalid)).toThrow(
      'Gateway Actions ingress configuration is invalid',
    );
});

test('A04–A05 require complete, separate origin-only Codex configuration', () => {
  const app = parseGatewayConfiguration({
    ...localSmoke,
    DEEPAUTO_CODEX_PROXY_PUBLIC_BASE_URL: 'https://code.example.test/v1',
  }).appConfiguration;
  expect(app.codexSmoke?.proxy.publicBaseUrl).toBe(
    'https://gateway.example.test/codex/proxy/v1',
  );
  expect(app.codexProxy?.publicBaseUrl).toBe('https://code.example.test/v1');
  for (const field of [
    'DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL',
    'DEEPAUTO_CODEX_UPSTREAM_API_KEY',
    'DEEPAUTO_CODEX_MODEL',
    'DEEPAUTO_CODEX_SESSION_TOKEN_SECRET',
  ]) {
    expect(() =>
      parseGatewayConfiguration({ ...localSmoke, [field]: undefined }),
    ).toThrow();
  }
  for (const origin of [
    'http://gateway.example.test',
    'https://gateway.example.test/extra',
    'https://gateway.example.test/extra/..',
    'https://gateway.example.test?field=1',
    'https://gateway.example.test/#',
    'https://name@gateway.example.test',
  ]) {
    expect(() =>
      parseGatewayConfiguration({
        ...localSmoke,
        DEEPAUTO_CODEX_SMOKE_GATEWAY_URL: origin,
      }),
    ).toThrow();
    expect(() =>
      parseGatewayConfiguration({
        ...localFeishu,
        DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: origin,
      }),
    ).toThrow();
  }
});

test('A06 Feishu ingress works with admission disabled and preserves exact pilot limits', () => {
  const disabled = parseGatewayConfiguration(localFeishu);
  expect(disabled.lark?.codexPilot).toBeUndefined();
  expect(disabled.actionsIngressPort).toBe(7682);
  const enabled = {
    ...localFeishu,
    LARK_CODEX_PILOT_ENABLED: 'true',
    LARK_CODEX_PILOT_MEMBER_ID: 'member',
    LARK_CODEX_PILOT_CHAT_ID: 'authorized',
    LARK_CODEX_PILOT_TEXT: 'synthetic',
  };
  expect(
    parseGatewayConfiguration({
      ...enabled,
      LARK_CODEX_PILOT_TEXT: undefined,
    }).lark?.codexPilot,
  ).toEqual({
    memberId: 'member',
    groupChatId: 'authorized',
  });
  expect(parseGatewayConfiguration(enabled).lark?.codexPilot?.texts).toEqual([
    'synthetic',
  ]);
  expect(
    parseGatewayConfiguration({
      ...enabled,
      LARK_CODEX_PILOT_TEXTS: JSON.stringify(['one', 'two']),
    }).lark?.codexPilot?.texts,
  ).toEqual(['one', 'two']);
  for (const change of [
    { LARK_TENANT_KEY: undefined },
    { LARK_CODEX_PILOT_MEMBER_ID: undefined },
    { LARK_CODEX_PILOT_CHAT_ID: 'other' },
    { LARK_CODEX_PILOT_TEXT: ' ' },
    { LARK_CODEX_PILOT_TEXT: 'x'.repeat(1001) },
    { LARK_CODEX_PILOT_TEXTS: '[]' },
    { LARK_CODEX_PILOT_TEXTS: JSON.stringify(Array(11).fill('synthetic')) },
    { LARK_OAUTH_REDIRECT_URI: 'http://127.0.0.1:7682/callback' },
  ])
    expect(() =>
      parseGatewayConfiguration({ ...enabled, ...change }),
    ).toThrow();
});

test('C07 local trace is opt-in and only configured for synthetic smoke', () => {
  expect(
    parseGatewayConfiguration(localSmoke).appConfiguration.codexSmoke?.trace,
  ).toBeUndefined();
  const traced = parseGatewayConfiguration({
    ...localSmoke,
    DEEPAUTO_ACTIONS_TRACE_ENABLED: 'true',
  });
  expect(typeof traced.appConfiguration.codexSmoke?.trace).toBe('function');
  expect(
    parseGatewayConfiguration({
      ...localFeishu,
      DEEPAUTO_ACTIONS_TRACE_ENABLED: 'true',
    }).appConfiguration.codexFeishu,
  ).not.toHaveProperty('trace');
  expect(() =>
    parseGatewayConfiguration({
      ...localSmoke,
      DEEPAUTO_ACTIONS_TRACE_ENABLED: 'yes',
    }),
  ).toThrow();
});

test('P2-B03 exact Feishu pilot text and array boundaries are enforced at startup', () => {
  const pilot = {
    ...localFeishu,
    LARK_CODEX_PILOT_ENABLED: 'true',
    LARK_CODEX_PILOT_MEMBER_ID: 'member',
    LARK_CODEX_PILOT_CHAT_ID: 'authorized',
  };
  const texts = (entries: string) =>
    parseGatewayConfiguration({
      ...pilot,
      LARK_CODEX_PILOT_TEXTS: entries,
    }).lark?.codexPilot?.texts;
  const longest = '问'.repeat(1_000);
  const ten = Array.from({ length: 10 }, (_, index) => `合成问题${index}`);
  for (const valid of [[longest], ten])
    expect(texts(JSON.stringify(valid))).toEqual(valid);
  for (const invalid of [
    [],
    [...ten, '超出数量'],
    [`${longest}问`],
    [''],
    [' 问题'],
    ['问题 '],
    [null],
    ['问题', 1],
    { texts: ten },
  ])
    expect(() => texts(JSON.stringify(invalid))).toThrow(
      'Gateway Feishu Codex configuration is invalid',
    );
  expect(() => texts('[')).toThrow(
    'Gateway Feishu Codex configuration is invalid',
  );
});

test('P2-E01/E02: an analysis or question workflow cannot occupy the code identity', () => {
  const valid = {
    ...baseEnvironment,
    DEEPAUTO_ACTIONS_OIDC_AUDIENCE: 'deepauto-actions',
    DEEPAUTO_ACTIONS_OIDC_REPOSITORY: 'example/synthetic',
    DEEPAUTO_ACTIONS_OIDC_REPOSITORY_ID: '42',
    DEEPAUTO_ACTIONS_OIDC_WORKFLOW_REF:
      'example/synthetic/.github/workflows/deepauto-execute.yml@refs/heads/main',
    DEEPAUTO_ACTIONS_OIDC_REF: 'refs/heads/main',
    DEEPAUTO_ACTIONS_OIDC_EVENT_NAME: 'workflow_dispatch',
  };
  for (const changed of [
    {
      DEEPAUTO_ACTIONS_OIDC_WORKFLOW_REF:
        'example/synthetic/.github/workflows/deepauto-analyze.yml@refs/heads/main',
    },
    { DEEPAUTO_ACTIONS_OIDC_AUDIENCE: 'deepauto-codex-feishu-v1' },
    { DEEPAUTO_ACTIONS_OIDC_REPOSITORY_ID: 'not-a-number' },
    { DEEPAUTO_ACTIONS_OIDC_REF: 'refs/heads/other' },
    { DEEPAUTO_ACTIONS_OIDC_EVENT_NAME: 'push' },
  ]) {
    expect(() => parseGatewayConfiguration({ ...valid, ...changed })).toThrow(
      'Gateway configuration is invalid',
    );
  }
});
