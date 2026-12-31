import { existsSync } from 'node:fs';
import {
  codexFeishuCapabilityId,
  codexFeishuOfficeCapabilityId,
  codexFeishuPilotTextSchema,
  codexGatewayOrigin,
  codexSmokeCapabilityId,
  defaultExecutionCapabilityId,
  larkOfficePilotSchema,
} from '@deepauto/contracts';
import {
  createLarkTokenCipher,
  createPrismaClient,
  createRedisConnection,
  type PrismaClient,
} from '@deepauto/db';
import {
  createGitHubAppIssueCommentPublisher,
  createGitHubAppPullRequestInspector,
  createGitHubAppPullRequestReviewReader,
  createGitHubAppRepositoryPermissionReader,
  createGitHubAppWorkflowController,
  createGitHubInstallationAccessToken,
  createGitHubMergeProvider,
  createGitHubOAuthProvider,
  createGitHubRepositoryBaseReader,
  type GitHubAppCredentials,
  hasGitHubCodePermission,
} from '@deepauto/github';
import {
  createFeishuClient,
  createLarkDataClient,
  createLarkOAuthProvider,
  createLarkOfficeCli,
} from '@deepauto/lark';
import { config as loadEnvironmentFile } from 'dotenv';
import { z } from 'zod';
import {
  configuredCodexProxy,
  createGatewayApp,
  type GatewayConfiguration,
} from './app';
import {
  matchesWorkflowTrustPolicy,
  workflowTrustPolicy,
} from './execution-identity';
import {
  createLarkIngress,
  type LarkIngressConfiguration,
} from './lark-ingress';
import {
  type LarkIngressLeader,
  type LarkIngressLeaseStore,
  startLarkIngressLeader,
} from './lark-ingress-leader';
import {
  createLarkOfficeOperations,
  isSingleOfficeDocument,
} from './lark-office-operations';

const optionalText = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().min(1).optional(),
);

const optionalUrl = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.url().optional(),
);

const firstPhaseAutomationRepository = 'liaowenjie15/DeepAuto-Agent';
const firstPhaseAutomationRepositoryId = '1423344804';

const gatewayConfigurationSchema = z.object({
  DATABASE_URL: z.url(),
  REDIS_URL: optionalUrl,
  GITHUB_WEBHOOK_SECRET: z.string().min(32),
  GITHUB_WORKSPACE_ID: z.string().trim().min(1),
  GITHUB_BOT_MENTION: z.string().trim().min(2),
  GITHUB_BOT_USER_ID: optionalText,
  GITHUB_BOT_LOGIN: optionalText,
  GITHUB_APP_ID: optionalText,
  GITHUB_APP_INSTALLATION_ID: optionalText,
  GITHUB_APP_PRIVATE_KEY: optionalText.transform((value) =>
    value?.replace(/\\n/g, '\n'),
  ),
  DEEPAUTO_GITHUB_REPOSITORY: optionalText,
  DEEPAUTO_GITHUB_REPOSITORY_ID: optionalText,
  DEEPAUTO_GITHUB_AUTOMATION_ENABLED: z
    .enum(['true', 'false'])
    .default('false'),
  DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY: optionalText,
  DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY_ID: optionalText,
  GITHUB_OAUTH_CLIENT_ID: optionalText,
  GITHUB_OAUTH_CLIENT_SECRET: optionalText,
  GITHUB_OAUTH_CALLBACK_URL: optionalUrl,
  DEEPAUTO_GITHUB_OAUTH_LOOPBACK_ENABLED: z
    .enum(['true', 'false'])
    .default('false'),
  LARK_APP_ID: optionalText,
  LARK_APP_SECRET: optionalText,
  LARK_TENANT_KEY: optionalText,
  LARK_BOT_OPEN_ID: optionalText,
  LARK_WORKSPACE_ID: optionalText,
  LARK_ALLOWED_GROUP_CHAT_IDS: optionalText,
  LARK_CODEX_PILOT_ENABLED: z.enum(['true', 'false']).default('false'),
  LARK_CODEX_PILOT_MEMBER_ID: optionalText,
  LARK_CODEX_PILOT_CHAT_ID: optionalText,
  LARK_CODEX_PILOT_TEXT: z.string().optional(),
  LARK_CODEX_PILOT_TEXTS: optionalText,
  LARK_CODEX_OFFICE_ENABLED: z.enum(['true', 'false']).default('false'),
  LARK_CODEX_OFFICE_REQUESTS: optionalText,
  LARK_CODEX_OFFICE_CLI_PATH: optionalText,
  LARK_CODEX_OFFICE_CLI_CONFIG_DIR: optionalText,
  LARK_CODEX_OFFICE_CLI_PROFILE: optionalText,
  LARK_TASK_CONTROL_ENABLED: z.enum(['true', 'false']).default('false'),
  LARK_CONVERSATION_ENABLED: z.enum(['true', 'false']).default('false'),
  LARK_ATTACHMENTS_ENABLED: z.enum(['true', 'false']).default('false'),
  DEEPAUTO_ARTIFACT_STORAGE_ROOT: optionalText.default(
    '/var/lib/deepauto/artifacts',
  ),
  LARK_REPOSITORY_ANALYSIS_ENABLED: z.enum(['true', 'false']).default('false'),
  DEEPAUTO_EXECUTION_PROGRESS_ENABLED: z
    .enum(['true', 'false'])
    .default('false'),
  LARK_OAUTH_REDIRECT_URI: optionalText,
  LARK_TOKEN_ENCRYPTION_KEY: optionalText,
  DEEPAUTO_GATEWAY_HOST: optionalText.default('127.0.0.1'),
  DEEPAUTO_ACTIONS_INGRESS_PORT: z.string().optional(),
  DEEPAUTO_ACTIONS_TRACE_ENABLED: z.enum(['true', 'false']).default('false'),
  DEEPAUTO_GATEWAY_PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65_535)
    .default(3000),
  DEEPAUTO_PILOT_ENABLED: z.enum(['true', 'false']).default('false'),
  DEEPAUTO_PILOT_MEMBER_ID: optionalText,
  DEEPAUTO_PILOT_REPOSITORY_ID: optionalText,
  DEEPAUTO_ACTIONS_OIDC_AUDIENCE: optionalText,
  DEEPAUTO_ACTIONS_OIDC_REPOSITORY: optionalText,
  DEEPAUTO_ACTIONS_OIDC_REPOSITORY_ID: optionalText,
  DEEPAUTO_ACTIONS_OIDC_WORKFLOW_REF: optionalText,
  DEEPAUTO_ACTIONS_OIDC_REF: optionalText,
  DEEPAUTO_ACTIONS_OIDC_EVENT_NAME: optionalText,
  DEEPAUTO_CODEX_PROXY_PUBLIC_BASE_URL: optionalText,
  DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: optionalText,
  DEEPAUTO_CODEX_SMOKE_GATEWAY_URL: optionalText,
  DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: optionalText,
  DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL: optionalText,
  DEEPAUTO_CODEX_UPSTREAM_API_KEY: optionalText,
  DEEPAUTO_CODEX_MODEL: optionalText,
  DEEPAUTO_CODEX_SESSION_TOKEN_SECRET: optionalText,
});

type ParsedGatewayEnvironment = z.infer<typeof gatewayConfigurationSchema>;

export const gatewayWebhookSchema = gatewayConfigurationSchema.pick({
  GITHUB_WEBHOOK_SECRET: true,
  GITHUB_WORKSPACE_ID: true,
  GITHUB_BOT_MENTION: true,
});

const listenerSchema = gatewayConfigurationSchema.pick({
  DEEPAUTO_GATEWAY_HOST: true,
  DEEPAUTO_GATEWAY_PORT: true,
  DEEPAUTO_ACTIONS_INGRESS_PORT: true,
});

export type GatewayRuntimeConfiguration = {
  host: string;
  port: number;
  actionsIngressPort?: number;
  githubAutomation?: {
    repository: string;
    repositoryId: string;
    oauth: {
      clientId: string;
      clientSecret: string;
      callbackUrl: string;
    };
  };
  appConfiguration: GatewayConfiguration;
  lark?: {
    appId: string;
    appSecret: string;
    tenantKey: string;
    workspaceId: string;
    botOpenId: string;
    allowedGroupChatIds: string[];
    taskControlEnabled?: boolean;
    conversationEnabled?: boolean;
    attachmentsEnabled?: boolean;
    attachmentCipher?: import('@deepauto/db').LarkTokenCipher;
    codexPilot?: LarkIngressConfiguration['codexPilot'];
    officeReservedTexts?: readonly string[];
    redisUrl: string;
  };
};

export type GatewayRuntime = {
  fetch: ReturnType<typeof createGatewayApp>['fetch'];
  close(): Promise<void>;
};

function requireCompleteGroup<T extends Record<string, string | undefined>>(
  values: T,
): { [Key in keyof T]: string } | undefined {
  const entries = Object.entries(values) as [keyof T, string | undefined][];
  const present = entries.filter(([, value]) => value !== undefined);
  if (present.length === 0) return undefined;
  if (present.length !== entries.length) {
    throw new Error('Gateway configuration is invalid');
  }
  return Object.fromEntries(entries) as { [Key in keyof T]: string };
}

function parseGitHubAppCredentials(
  environment: ParsedGatewayEnvironment,
): GitHubAppCredentials | undefined {
  const credentials = requireCompleteGroup({
    appId: environment.GITHUB_APP_ID,
    installationId: environment.GITHUB_APP_INSTALLATION_ID,
    privateKey: environment.GITHUB_APP_PRIVATE_KEY,
  });
  return credentials;
}

function parseActionsConfiguration(environment: ParsedGatewayEnvironment) {
  const policy = requireCompleteGroup({
    audience: environment.DEEPAUTO_ACTIONS_OIDC_AUDIENCE,
    repository: environment.DEEPAUTO_ACTIONS_OIDC_REPOSITORY,
    repositoryId: environment.DEEPAUTO_ACTIONS_OIDC_REPOSITORY_ID,
    workflowRef: environment.DEEPAUTO_ACTIONS_OIDC_WORKFLOW_REF,
    ref: environment.DEEPAUTO_ACTIONS_OIDC_REF,
    eventName: environment.DEEPAUTO_ACTIONS_OIDC_EVENT_NAME,
  });
  if (
    policy &&
    !matchesWorkflowTrustPolicy(defaultExecutionCapabilityId, policy)
  )
    throw new Error('Gateway configuration is invalid');
  return policy ? { oidcTrustPolicy: policy } : undefined;
}

function parseCodexProxyConfiguration(
  environment: ParsedGatewayEnvironment,
  publicBaseUrl = environment.DEEPAUTO_CODEX_PROXY_PUBLIC_BASE_URL,
) {
  const configuration = requireCompleteGroup({
    publicBaseUrl,
    upstreamResponsesUrl: environment.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL,
    upstreamApiKey: environment.DEEPAUTO_CODEX_UPSTREAM_API_KEY,
    model: environment.DEEPAUTO_CODEX_MODEL,
    sessionTokenSecret: environment.DEEPAUTO_CODEX_SESSION_TOKEN_SECRET,
  });
  return configuration;
}

function parseCodexSmokeConfiguration(
  environment: ParsedGatewayEnvironment,
): GatewayConfiguration['codexSmoke'] {
  const workspaceId = environment.DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID;
  const gatewayUrl = environment.DEEPAUTO_CODEX_SMOKE_GATEWAY_URL;
  if (!workspaceId && !gatewayUrl) return undefined;
  const origin = gatewayUrl && codexGatewayOrigin(gatewayUrl);
  if (!workspaceId || !origin) {
    throw new Error('Gateway Codex smoke configuration is invalid');
  }
  const proxy = parseCodexProxyConfiguration(
    environment,
    `${origin}/codex/proxy/v1`,
  );
  if (!proxy) throw new Error('Gateway Codex smoke configuration is invalid');

  return {
    workspaceId,
    trace:
      environment.DEEPAUTO_ACTIONS_TRACE_ENABLED === 'true'
        ? (event) => console.info(JSON.stringify(event))
        : undefined,
    oidcTrustPolicy: workflowTrustPolicy(codexSmokeCapabilityId),
    proxy: { ...proxy, sessionTtlMilliseconds: 10 * 60_000 },
  };
}

function parseCodexFeishuConfiguration(
  environment: ParsedGatewayEnvironment,
  scope?: NonNullable<GatewayConfiguration['codexFeishu']>['scope'],
): GatewayConfiguration['codexFeishu'] {
  const gatewayUrl = environment.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL;
  if (!gatewayUrl) return undefined;
  const origin = codexGatewayOrigin(gatewayUrl);
  if (!scope || !origin)
    throw new Error('Gateway Feishu Codex configuration is invalid');
  const proxy = parseCodexProxyConfiguration(
    environment,
    `${origin}/codex/proxy/v1`,
  );
  if (!proxy) throw new Error('Gateway Feishu Codex configuration is invalid');
  return {
    scope: {
      workspaceId: scope.workspaceId,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
    },
    oidcTrustPolicy: workflowTrustPolicy(codexFeishuCapabilityId),
    proxy: { ...proxy, sessionTtlMilliseconds: 10 * 60_000 },
  };
}

export class ActionsIngressConfigurationError extends Error {
  constructor() {
    super('Gateway Actions ingress configuration is invalid');
  }
}

export function parseGatewayPorts(environment: NodeJS.ProcessEnv) {
  const parsed = listenerSchema.safeParse(environment);
  if (!parsed.success) throw new ActionsIngressConfigurationError();
  const {
    DEEPAUTO_GATEWAY_HOST: host,
    DEEPAUTO_GATEWAY_PORT: port,
    DEEPAUTO_ACTIONS_INGRESS_PORT: value,
  } = parsed.data;
  if (value === undefined) return { host, port, actionsIngressPort: undefined };
  const actionsIngressPort = Number(value);
  if (
    !/^\d+$/.test(value) ||
    actionsIngressPort < 1 ||
    actionsIngressPort > 65_535 ||
    actionsIngressPort === port ||
    host !== '127.0.0.1'
  )
    throw new ActionsIngressConfigurationError();
  return { host, port, actionsIngressPort };
}

function requireActionsProxy(
  smoke: GatewayConfiguration['codexSmoke'],
  feishu: GatewayConfiguration['codexFeishu'],
) {
  if (!smoke && !feishu) throw new ActionsIngressConfigurationError();
  try {
    if (smoke) configuredCodexProxy(smoke.proxy);
    if (feishu) configuredCodexProxy(feishu.proxy);
  } catch {
    throw new ActionsIngressConfigurationError();
  }
}

function parseLarkCodexPilot(
  environment: ParsedGatewayEnvironment,
  codexFeishu: GatewayConfiguration['codexFeishu'],
  allowedGroups: readonly string[],
): LarkIngressConfiguration['codexPilot'] {
  if (environment.LARK_CODEX_PILOT_ENABLED !== 'true') return undefined;
  const memberId = environment.LARK_CODEX_PILOT_MEMBER_ID;
  const groupChatId = environment.LARK_CODEX_PILOT_CHAT_ID;
  if (
    !codexFeishu ||
    !memberId ||
    !groupChatId ||
    !allowedGroups.includes(groupChatId)
  )
    throw new Error('Gateway Feishu Codex configuration is invalid');
  // 旧部署的问句清单仍然收窄准入，不能因升级就扩大已授权的正文范围。
  if (
    environment.LARK_CODEX_PILOT_TEXT === undefined &&
    environment.LARK_CODEX_PILOT_TEXTS === undefined
  )
    return { memberId, groupChatId };
  let entries: unknown = [environment.LARK_CODEX_PILOT_TEXT];
  if (environment.LARK_CODEX_PILOT_TEXTS) {
    try {
      entries = JSON.parse(environment.LARK_CODEX_PILOT_TEXTS);
    } catch {
      throw new Error('Gateway Feishu Codex configuration is invalid');
    }
  }
  const texts = z
    .array(codexFeishuPilotTextSchema)
    .min(1)
    .max(10)
    .safeParse(entries);
  if (!texts.success)
    throw new Error('Gateway Feishu Codex configuration is invalid');
  return { memberId, groupChatId, texts: texts.data };
}

function reservedOfficeTexts(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  try {
    const parsed = z
      .array(z.object({ text: codexFeishuPilotTextSchema }))
      .max(20)
      .safeParse(JSON.parse(value));
    return parsed.success ? parsed.data.map(({ text }) => text) : undefined;
  } catch {
    return undefined;
  }
}

function parseLarkOffice(
  environment: ParsedGatewayEnvironment,
  feishu: GatewayConfiguration['codexFeishu'],
  lark:
    | {
        appId: string;
        appSecret: string;
        tenantKey: string;
        redirectUri: string;
        encryptionKey: string;
        botOpenId: string;
      }
    | undefined,
  allowedGroups: readonly string[],
  qa: LarkIngressConfiguration['codexPilot'],
): GatewayConfiguration['codexFeishuOffice'] {
  if (environment.LARK_CODEX_OFFICE_ENABLED !== 'true') return undefined;
  try {
    const executable = environment.LARK_CODEX_OFFICE_CLI_PATH;
    const configDir = environment.LARK_CODEX_OFFICE_CLI_CONFIG_DIR;
    const profile = environment.LARK_CODEX_OFFICE_CLI_PROFILE;
    if (
      !feishu ||
      !lark ||
      !executable ||
      !configDir ||
      !profile ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(profile) ||
      !environment.LARK_CODEX_OFFICE_REQUESTS
    )
      throw new Error();
    const pilot = larkOfficePilotSchema.parse({
      memberId: environment.LARK_CODEX_PILOT_MEMBER_ID,
      groupChatId: environment.LARK_CODEX_PILOT_CHAT_ID,
      requests: JSON.parse(environment.LARK_CODEX_OFFICE_REQUESTS),
    });
    const texts = pilot.requests.map(({ text }) => text);
    if (
      !allowedGroups.includes(pilot.groupChatId) ||
      new Set(texts).size !== texts.length ||
      texts.some((text) => qa?.texts?.includes(text) || text.startsWith('/')) ||
      pilot.requests.some(
        (request) =>
          request.operation === 'read' &&
          !isSingleOfficeDocument(request.text, request.url),
      )
    )
      throw new Error();
    return {
      ...feishu,
      scope: {
        workspaceId: feishu.scope.workspaceId,
        appId: feishu.scope.appId,
        tenantKey: feishu.scope.tenantKey,
        office: { memberId: pilot.memberId, groupChatId: pilot.groupChatId },
      },
      oidcTrustPolicy: workflowTrustPolicy(codexFeishuOfficeCapabilityId),
      service: {
        pilot,
        botOpenId: lark.botOpenId,
        cli: createLarkOfficeCli({
          executable,
          configDir,
          profile,
          appId: lark.appId,
        }),
        oauth: createLarkOAuthProvider(lark),
        cipher: createLarkTokenCipher(lark.encryptionKey),
        client: createFeishuClient(lark),
      },
    };
  } catch {
    throw new Error('Gateway Feishu office configuration is invalid');
  }
}

function parseGitHubAutomationConfiguration(
  environment: ParsedGatewayEnvironment,
  appCredentials: GitHubAppCredentials | undefined,
) {
  const target = requireCompleteGroup({
    repository: environment.DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY,
    repositoryId: environment.DEEPAUTO_GITHUB_AUTOMATION_REPOSITORY_ID,
  });
  const oauth = requireCompleteGroup({
    clientId: environment.GITHUB_OAUTH_CLIENT_ID,
    clientSecret: environment.GITHUB_OAUTH_CLIENT_SECRET,
    callbackUrl: environment.GITHUB_OAUTH_CALLBACK_URL,
  });

  if (environment.DEEPAUTO_GITHUB_AUTOMATION_ENABLED === 'false') {
    return undefined;
  }
  if (
    !target ||
    !oauth ||
    !appCredentials ||
    !environment.GITHUB_BOT_USER_ID ||
    !environment.GITHUB_BOT_LOGIN ||
    target.repository !== firstPhaseAutomationRepository ||
    target.repositoryId !== firstPhaseAutomationRepositoryId ||
    (environment.DEEPAUTO_GITHUB_REPOSITORY &&
      environment.DEEPAUTO_GITHUB_REPOSITORY !== target.repository) ||
    (environment.DEEPAUTO_GITHUB_REPOSITORY_ID &&
      environment.DEEPAUTO_GITHUB_REPOSITORY_ID !== target.repositoryId)
  ) {
    throw new Error('Gateway GitHub automation configuration is invalid');
  }

  const callbackUrl = new URL(oauth.callbackUrl);
  const hasSafeCallbackShape =
    callbackUrl.pathname === '/github/oauth/callback' &&
    !callbackUrl.search &&
    !callbackUrl.hash &&
    !callbackUrl.username &&
    !callbackUrl.password;
  const hasPublicHttpsCallback =
    callbackUrl.protocol === 'https:' &&
    callbackUrl.hostname !== 'localhost' &&
    callbackUrl.hostname !== '127.0.0.1';
  const hasExplicitLoopbackCallback =
    environment.DEEPAUTO_GITHUB_OAUTH_LOOPBACK_ENABLED === 'true' &&
    callbackUrl.protocol === 'http:' &&
    callbackUrl.hostname === '127.0.0.1' &&
    Number(callbackUrl.port || 80) === environment.DEEPAUTO_GATEWAY_PORT;

  if (
    !hasSafeCallbackShape ||
    (!hasPublicHttpsCallback && !hasExplicitLoopbackCallback)
  ) {
    throw new Error('Gateway GitHub automation configuration is invalid');
  }

  return {
    repository: target.repository,
    repositoryId: target.repositoryId,
    oauth,
  };
}

function pilotConfiguration(
  environment: ParsedGatewayEnvironment,
  appCredentials: GitHubAppCredentials | undefined,
  githubActions: GatewayConfiguration['githubActions'],
  codexProxy: GatewayConfiguration['codexProxy'],
): NonNullable<GatewayConfiguration['pilotAdmission']> {
  if (environment.DEEPAUTO_PILOT_ENABLED === 'false') {
    return { enabled: false };
  }
  if (
    !environment.DEEPAUTO_PILOT_MEMBER_ID ||
    !environment.DEEPAUTO_PILOT_REPOSITORY_ID ||
    !environment.GITHUB_BOT_USER_ID ||
    !environment.GITHUB_BOT_LOGIN ||
    !appCredentials ||
    !githubActions ||
    !codexProxy
  ) {
    throw new Error('Gateway configuration is invalid');
  }
  return {
    enabled: true,
    allowedWorkspaceIds: [environment.GITHUB_WORKSPACE_ID],
    allowedMemberIds: [environment.DEEPAUTO_PILOT_MEMBER_ID],
    allowedRepositoryIds: [environment.DEEPAUTO_PILOT_REPOSITORY_ID],
  };
}

export function loadGatewayEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const environmentFile = environment.DEEPAUTO_ENV_FILE ?? '.env.local';
  if (existsSync(environmentFile)) {
    loadEnvironmentFile({
      path: environmentFile,
      quiet: true,
      override: false,
    });
  }
}

export function parseGatewayConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): GatewayRuntimeConfiguration {
  const parsed = gatewayConfigurationSchema.safeParse(environment);
  if (!parsed.success) throw new Error('Gateway configuration is invalid');

  try {
    const githubAppCredentials = parseGitHubAppCredentials(parsed.data);
    const githubActions = parseActionsConfiguration(parsed.data);
    const githubReviewActions = githubActions
      ? {
          oidcTrustPolicy: {
            ...githubActions.oidcTrustPolicy,
            workflowRef: githubActions.oidcTrustPolicy.workflowRef.replace(
              /\/deepauto-execute\.yml@refs\/heads\/main$/,
              '/deepauto-review.yml@refs/heads/main',
            ),
          },
        }
      : undefined;
    if (
      githubReviewActions &&
      githubReviewActions.oidcTrustPolicy.workflowRef ===
        githubActions?.oidcTrustPolicy.workflowRef
    ) {
      throw new Error('Gateway review workflow OIDC policy is invalid');
    }
    const codexSmoke = parseCodexSmokeConfiguration(parsed.data);
    const codexProxy =
      (codexSmoke || parsed.data.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL) &&
      !parsed.data.DEEPAUTO_CODEX_PROXY_PUBLIC_BASE_URL
        ? undefined
        : parseCodexProxyConfiguration(parsed.data);
    const githubAutomation = parseGitHubAutomationConfiguration(
      parsed.data,
      githubAppCredentials,
    );
    const githubCodePermissionReader = githubAppCredentials
      ? createGitHubAppRepositoryPermissionReader(githubAppCredentials)
      : undefined;
    const lark = requireCompleteGroup({
      appId: parsed.data.LARK_APP_ID,
      appSecret: parsed.data.LARK_APP_SECRET,
      tenantKey: parsed.data.LARK_TENANT_KEY,
      workspaceId: parsed.data.LARK_WORKSPACE_ID,
      botOpenId: parsed.data.LARK_BOT_OPEN_ID,
      redirectUri: parsed.data.LARK_OAUTH_REDIRECT_URI,
      encryptionKey: parsed.data.LARK_TOKEN_ENCRYPTION_KEY,
    });
    const allowedGroupChatIds = (parsed.data.LARK_ALLOWED_GROUP_CHAT_IDS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const codexFeishu = parseCodexFeishuConfiguration(parsed.data, lark);
    const nativeClient = lark && createLarkDataClient(lark);
    const ports = parseGatewayPorts(environment);
    if (ports.actionsIngressPort !== undefined)
      requireActionsProxy(codexSmoke, codexFeishu);
    const codexPilot = parseLarkCodexPilot(
      parsed.data,
      codexFeishu,
      allowedGroupChatIds,
    );
    const codexFeishuOffice = parseLarkOffice(
      parsed.data,
      codexFeishu,
      lark,
      allowedGroupChatIds,
      codexPilot,
    );
    if (
      parsed.data.LARK_REPOSITORY_ANALYSIS_ENABLED === 'true' &&
      (!githubActions || !githubAppCredentials || !lark || !codexProxy)
    )
      throw new Error(
        'Gateway repository analysis configuration is incomplete',
      );
    if (
      parsed.data.LARK_ATTACHMENTS_ENABLED === 'true' &&
      (!lark || !githubActions || !githubAppCredentials || !codexProxy)
    )
      throw new Error('Gateway attachment configuration is incomplete');
    const redisUrl = parsed.data.REDIS_URL;
    if (lark && !redisUrl) {
      throw new Error('Gateway configuration is invalid');
    }
    if (lark) {
      const redirect = new URL(lark.redirectUri);
      if (
        redirect.pathname !== '/callback' ||
        Number(redirect.port || (redirect.protocol === 'https:' ? 443 : 80)) !==
          parsed.data.DEEPAUTO_GATEWAY_PORT ||
        !['https:', 'http:'].includes(redirect.protocol) ||
        (redirect.protocol === 'http:' &&
          !['localhost', '127.0.0.1'].includes(redirect.hostname))
      ) {
        throw new Error('Gateway configuration is invalid');
      }
    }
    const pilotAdmission = pilotConfiguration(
      parsed.data,
      githubAppCredentials,
      githubActions,
      codexProxy,
    );
    return {
      ...ports,
      githubAutomation,
      lark:
        lark && redisUrl
          ? {
              appId: lark.appId,
              appSecret: lark.appSecret,
              tenantKey: lark.tenantKey,
              workspaceId: lark.workspaceId,
              botOpenId: lark.botOpenId,
              conversationEnabled:
                parsed.data.LARK_CONVERSATION_ENABLED === 'true',
              attachmentsEnabled:
                parsed.data.LARK_ATTACHMENTS_ENABLED === 'true',
              attachmentCipher: createLarkTokenCipher(lark.encryptionKey),
              taskControlEnabled:
                parsed.data.LARK_TASK_CONTROL_ENABLED === 'true',
              allowedGroupChatIds,
              codexPilot,
              officeReservedTexts: reservedOfficeTexts(
                parsed.data.LARK_CODEX_OFFICE_REQUESTS,
              ),
              redisUrl,
            }
          : undefined,
      appConfiguration: {
        attachments:
          lark && githubActions && githubAppCredentials
            ? {
                enabled: parsed.data.LARK_ATTACHMENTS_ENABLED === 'true',
                workspaceId: lark.workspaceId,
                appId: lark.appId,
                tenantKey: lark.tenantKey,
                repositoryId: githubActions.oidcTrustPolicy.repositoryId,
                allowedGroupChatIds: (
                  parsed.data.LARK_ALLOWED_GROUP_CHAT_IDS ?? ''
                )
                  .split(',')
                  .map((value) => value.trim())
                  .filter(Boolean),
                cipher: createLarkTokenCipher(lark.encryptionKey),
                storageRoot: parsed.data.DEEPAUTO_ARTIFACT_STORAGE_ROOT,
                oidcTrustPolicy: githubActions.oidcTrustPolicy,
                controller:
                  createGitHubAppWorkflowController(githubAppCredentials),
              }
            : undefined,
        executionProgressEnabled:
          parsed.data.DEEPAUTO_EXECUTION_PROGRESS_ENABLED === 'true',
        prisma: createPrismaClient(parsed.data.DATABASE_URL),
        githubWebhookSecret: parsed.data.GITHUB_WEBHOOK_SECRET,
        githubWorkspaceId: parsed.data.GITHUB_WORKSPACE_ID,
        githubBotMention: parsed.data.GITHUB_BOT_MENTION,
        githubBotUserId: parsed.data.GITHUB_BOT_USER_ID,
        codeTasks:
          githubActions && lark && githubCodePermissionReader && codexProxy
            ? {
                workspaceId: lark.workspaceId,
                appId: lark.appId,
                tenantKey: lark.tenantKey,
                allowedGroupChatIds,
                repository: githubActions.oidcTrustPolicy.repository,
                repositoryId: githubActions.oidcTrustPolicy.repositoryId,
                hasPermission: (identity) =>
                  hasGitHubCodePermission(githubCodePermissionReader, identity),
              }
            : undefined,
        githubAutomation:
          githubAutomation && githubAppCredentials
            ? {
                development:
                  githubActions &&
                  lark &&
                  codexProxy &&
                  githubActions.oidcTrustPolicy.repository ===
                    githubAutomation.repository &&
                  githubActions.oidcTrustPolicy.repositoryId ===
                    githubAutomation.repositoryId
                    ? {
                        readBase: createGitHubRepositoryBaseReader(
                          githubAppCredentials,
                          githubAutomation.repository,
                          githubAutomation.repositoryId,
                        ),
                        inspectEditable: createGitHubMergeProvider(
                          githubAppCredentials,
                          {
                            repository: githubAutomation.repository,
                            repositoryId: githubAutomation.repositoryId,
                          },
                        ).inspectEditable,
                      }
                    : undefined,
                repository: githubAutomation.repository,
                repositoryId: githubAutomation.repositoryId,
                permissionReader:
                  createGitHubAppRepositoryPermissionReader(
                    githubAppCredentials,
                  ),
              }
            : undefined,
        githubOAuth: githubAutomation
          ? {
              provider: createGitHubOAuthProvider({
                ...githubAutomation.oauth,
                allowLoopbackCallback:
                  parsed.data.DEEPAUTO_GITHUB_OAUTH_LOOPBACK_ENABLED === 'true',
              }),
            }
          : undefined,
        githubPullRequestInspector: githubAppCredentials
          ? createGitHubAppPullRequestInspector(githubAppCredentials)
          : undefined,
        githubCodePermissionReader,
        githubPullRequestReviewReader: githubAppCredentials
          ? createGitHubAppPullRequestReviewReader(githubAppCredentials)
          : undefined,
        githubActions,
        githubReviewActions,
        repositoryAnalysis:
          githubActions && githubAppCredentials && lark && codexProxy
            ? {
                enabled:
                  parsed.data.LARK_REPOSITORY_ANALYSIS_ENABLED === 'true',
                supplements: githubCodePermissionReader && {
                  workspaceId: lark.workspaceId,
                  appId: lark.appId,
                  tenantKey: lark.tenantKey,
                  allowedGroupChatIds,
                  hasPermission: (identity) =>
                    hasGitHubCodePermission(
                      githubCodePermissionReader,
                      identity,
                    ),
                },
                cipher: createLarkTokenCipher(lark.encryptionKey),
                oidcTrustPolicy: workflowTrustPolicy(
                  'repository.analyze.v1',
                  githubActions.oidcTrustPolicy,
                ),
                controller:
                  createGitHubAppWorkflowController(githubAppCredentials),
                issueReadToken: () =>
                  createGitHubInstallationAccessToken(
                    githubAppCredentials,
                    githubActions.oidcTrustPolicy.repository,
                    {},
                    { contents: 'read' },
                  ),
                proxy: codexProxy,
              }
            : undefined,
        githubReviewReadTokenProvider: githubAppCredentials
          ? {
              issue: (repository) =>
                createGitHubInstallationAccessToken(
                  githubAppCredentials,
                  repository,
                  {},
                  { contents: 'read', pull_requests: 'read' },
                ),
            }
          : undefined,
        githubCommentReceiptPublisher: githubAppCredentials
          ? createGitHubAppIssueCommentPublisher(githubAppCredentials)
          : undefined,
        codexProxy,
        codexSmoke,
        codexFeishu: codexFeishu && {
          ...codexFeishu,
          native: nativeClient && {
            allowedGroupChatIds,
            botAccessToken: nativeClient.botAccessToken,
            canEditNative: nativeClient.canEditNative,
          },
          supplementPilot: codexPilot && {
            memberId: codexPilot.memberId,
            groupChatId: codexPilot.groupChatId,
          },
        },
        codexFeishuOffice,
        pilotAdmission,
        larkOAuth: lark
          ? {
              workspaceId: lark.workspaceId,
              appId: lark.appId,
              tenantKey: lark.tenantKey,
              provider: createLarkOAuthProvider({
                appId: lark.appId,
                appSecret: lark.appSecret,
                redirectUri: lark.redirectUri,
              }),
              cipher: createLarkTokenCipher(lark.encryptionKey),
            }
          : undefined,
      },
    };
  } catch (error) {
    if (error instanceof ActionsIngressConfigurationError) throw error;
    if (
      error instanceof Error &&
      [
        'Gateway GitHub automation configuration is invalid',
        'Gateway review workflow OIDC policy is invalid',
        'Gateway Codex smoke configuration is invalid',
        'Gateway Feishu Codex configuration is invalid',
        'Gateway repository analysis configuration is incomplete',
      ].includes(error.message)
    ) {
      throw error;
    }
    throw new Error('Gateway configuration is invalid');
  }
}

export async function startGatewayRuntime(
  configuration: GatewayRuntimeConfiguration,
  dependencies: {
    prisma?: PrismaClient;
    larkIngressLeaseStore?: LarkIngressLeaseStore;
  } = {},
): Promise<GatewayRuntime> {
  const prisma = dependencies.prisma ?? configuration.appConfiguration.prisma;
  const larkConfiguration = configuration.lark;
  const analysis = configuration.appConfiguration.repositoryAnalysis;
  const code = configuration.appConfiguration.codeTasks;
  let ownedRedis: ReturnType<typeof createRedisConnection> | undefined;
  let larkLeader: LarkIngressLeader | undefined;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      await larkLeader?.close();
    } finally {
      try {
        await ownedRedis?.quit();
      } finally {
        await prisma.$disconnect();
      }
    }
  }

  try {
    await prisma.$connect();
    const app = createGatewayApp({ ...configuration.appConfiguration, prisma });
    const office = configuration.appConfiguration.codexFeishuOffice?.service;
    const officeOperations =
      office && createLarkOfficeOperations(prisma, office);
    if (larkConfiguration && !dependencies.larkIngressLeaseStore)
      ownedRedis = createRedisConnection(larkConfiguration.redisUrl);
    const larkLeaseStore = dependencies.larkIngressLeaseStore ?? ownedRedis;
    larkLeader =
      larkConfiguration && larkLeaseStore
        ? await startLarkIngressLeader({
            store: larkLeaseStore,
            appId: larkConfiguration.appId,
            tenantKey: larkConfiguration.tenantKey,
            workspaceId: larkConfiguration.workspaceId,
            createIngress: (canAccept) =>
              createLarkIngress(
                prisma,
                {
                  ...larkConfiguration,
                  nativeExecution: Boolean(
                    configuration.appConfiguration.codexFeishu?.native,
                  ),
                  repositoryAnalysisEnabled: analysis?.enabled,
                  codeRepository: code && {
                    repository: code.repository,
                    repositoryId: code.repositoryId,
                  },
                  analysisRepository:
                    analysis?.enabled && analysis.supplements
                      ? {
                          repository: analysis.oidcTrustPolicy.repository,
                          repositoryId: analysis.oidcTrustPolicy.repositoryId,
                        }
                      : undefined,
                  client: createFeishuClient(larkConfiguration),
                  office:
                    office && officeOperations
                      ? {
                          pilot: office.pilot,
                          confirm: officeOperations.confirm,
                          authorize: officeOperations.authorize,
                        }
                      : undefined,
                  githubAutomation:
                    configuration.appConfiguration.githubAutomation &&
                    configuration.appConfiguration.githubOAuth
                      ? {
                          ...configuration.appConfiguration.githubAutomation,
                          oauthProvider:
                            configuration.appConfiguration.githubOAuth.provider,
                        }
                      : undefined,
                },
                undefined,
                canAccept,
              ),
          })
        : undefined;
    return { fetch: app.fetch, close };
  } catch {
    await close();
    throw new Error(
      larkConfiguration
        ? 'Lark message ingress failed to start'
        : 'Gateway runtime failed to start',
    );
  }
}
