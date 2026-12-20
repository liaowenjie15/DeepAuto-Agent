import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import {
  attachmentPolicySchema,
  codexFeishuCapabilityId,
  codexFeishuOfficeCapabilityId,
  codexFeishuOfficeWorkflow,
  codexFeishuWorkflow,
  codexGatewayOrigin,
  codexSmokeCapabilityId,
  codexSmokeRepository,
  codexSmokeRepositoryId,
  larkProgressPolicySchema,
} from '@deepauto/contracts';
import {
  createLarkTokenCipher,
  createPrismaClient,
  createRedisConnection,
  type PrismaClient,
} from '@deepauto/db';
import {
  createGitHubAppWorkflowController,
  createGitHubRepositoryBaseReader,
  createGitHubRepositoryLatestPullRequestReader,
  type GitHubFetch,
} from '@deepauto/github';
import { createFeishuClient } from '@deepauto/lark';
import {
  GitHubActionsAnalysisExecutor,
  GitHubActionsExecutor,
  GitHubActionsReviewExecutor,
} from '@deepauto/runner-manager';
import { config as loadEnvironmentFile } from 'dotenv';
import type IORedis from 'ioredis';
import { z } from 'zod';
import {
  type ExecutionControlWorkerRuntime,
  startExecutionControlWorkerRuntime,
} from './execution-control-worker-runtime';
import {
  type GitHubActionsWorkerRuntime,
  startGitHubActionsWorkerRuntime,
} from './github-actions-worker-runtime';
import { startLarkAttachmentRuntime } from './lark-attachment-runtime';
import { larkBaseFieldTableFromUrl } from './lark-base-request';
import {
  type LarkChatRuntime,
  startLarkChatRuntime,
} from './lark-chat-runtime';
import { startLarkProgressRuntime } from './lark-progress-runtime';
import { startLarkTaskControlRuntime } from './lark-task-control-runtime';
import { startPrReviewRuntime } from './pr-review-runtime';

const optionalText = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().min(1).optional(),
);

const workerConfigurationSchema = z.object({
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  GITHUB_APP_ID: z.string().trim().min(1),
  GITHUB_APP_INSTALLATION_ID: z.string().trim().min(1),
  GITHUB_APP_PRIVATE_KEY: z
    .string()
    .trim()
    .min(1)
    .transform((value) => value.replace(/\\n/g, '\n')),
  GITHUB_BOT_USER_ID: z.string().regex(/^[1-9]\d*$/),
  DEEPAUTO_GITHUB_REPOSITORY: z
    .string()
    .trim()
    .regex(/^[^/\s]+\/[^/\s]+$/),
  DEEPAUTO_GITHUB_REPOSITORY_ID: z.string().trim().min(1),
  DEEPAUTO_EXECUTION_QUEUE_NAME: optionalText.default('deepauto-execute'),
  DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME: optionalText.default(
    'deepauto-execution-control',
  ),
  DEEPAUTO_WORKER_ID: optionalText,
  DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: optionalText,
  DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: optionalText,
  LARK_APP_ID: optionalText,
  LARK_APP_SECRET: optionalText,
  LARK_TENANT_KEY: optionalText,
  LARK_WORKSPACE_ID: optionalText,
  LARK_ALLOWED_GROUP_CHAT_IDS: optionalText,
  LARK_BASE_CLI_PROFILE: optionalText,
  LARK_BASE_CLI_CHAT_ID: optionalText,
  LARK_BASE_CLI_FOLDER_TOKEN: optionalText,
  LARK_BASE_CLI_FOLDER_EDITORS_VERIFIED: z.enum(['true', 'false']).optional(),
  LARK_BASE_CLI_FIELD_TABLE_URL: optionalText.refine(
    (url) => !url || Boolean(larkBaseFieldTableFromUrl(url)),
    'Expected a Feishu Base URL with one table= parameter',
  ),
  LARK_BASE_CLI_FIELD_EDITORS_VERIFIED: z.enum(['true', 'false']).optional(),
  LARK_DYNAMIC_REACTIONS_ENABLED: z.enum(['true', 'false']).optional(),
  LARK_CONVERSATION_ENABLED: z.enum(['true', 'false']).default('false'),
  LARK_ATTACHMENTS_ENABLED: z.enum(['true', 'false']).default('false'),
  DEEPAUTO_ARTIFACT_STORAGE_ROOT: optionalText.default(
    '/var/lib/deepauto/artifacts',
  ),
  LARK_REPOSITORY_ANALYSIS_ENABLED: z.enum(['true', 'false']).default('false'),
  LARK_PLAN_TTL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(3_600_000)
    .default(900_000),
  LARK_PROGRESS_ENABLED: z.enum(['true', 'false']).default('false'),
  LARK_PROGRESS_MINIMUM_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(3_600_000)
    .default(60_000),
  LARK_PROGRESS_CHAT_WAIT_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(3_600_000)
    .default(120_000),
  LARK_PROGRESS_WAITING_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(300_000)
    .max(3_600_000)
    .default(600_000),
  LARK_PROGRESS_MAXIMUM_NOTIFICATIONS: z.coerce
    .number()
    .int()
    .min(1)
    .max(20)
    .default(20),
  LARK_PROGRESS_WORKSPACE_PER_MINUTE: z.coerce
    .number()
    .int()
    .min(1)
    .max(30)
    .default(30),
  LARK_OAUTH_REDIRECT_URI: optionalText,
  LARK_TOKEN_ENCRYPTION_KEY: optionalText,
  LARK_BOT_RESOURCE_TOKENS: optionalText,
  DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL: optionalText,
  DEEPAUTO_CODEX_UPSTREAM_API_KEY: optionalText,
  DEEPAUTO_CODEX_MODEL: optionalText,
  LARK_REACTION_DEEPSEEK_API_KEY: optionalText,
});

export type WorkerConfiguration = z.infer<typeof workerConfigurationSchema>;

export const workerGitHubIdentitySchema = workerConfigurationSchema.pick({
  GITHUB_APP_ID: true,
  GITHUB_APP_INSTALLATION_ID: true,
  GITHUB_APP_PRIVATE_KEY: true,
  GITHUB_BOT_USER_ID: true,
});

export const workerQueueSchema = workerConfigurationSchema.pick({
  DEEPAUTO_EXECUTION_QUEUE_NAME: true,
  DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME: true,
});

export type WorkerRuntime = {
  close(): Promise<void>;
};

export function loadWorkerEnvironment(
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

export function parseWorkerConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): WorkerConfiguration {
  const parsed = workerConfigurationSchema.safeParse(environment);
  if (!parsed.success) throw new Error('Worker configuration is invalid');
  const feishuUrl = parsed.data.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL;
  if (feishuUrl && !codexGatewayOrigin(feishuUrl))
    throw new Error('Worker Feishu Codex origin is invalid');
  const larkFields = [
    parsed.data.LARK_APP_ID,
    parsed.data.LARK_APP_SECRET,
    parsed.data.LARK_TENANT_KEY,
    parsed.data.LARK_WORKSPACE_ID,
    parsed.data.LARK_TOKEN_ENCRYPTION_KEY,
  ];
  if (larkFields.some(Boolean) && !larkFields.every(Boolean)) {
    throw new Error('Worker Lark configuration is incomplete');
  }
  if (
    parsed.data.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL &&
    !larkFields.every(Boolean)
  )
    throw new Error('Worker Feishu Codex receipt configuration is incomplete');
  const chatFields = [
    parsed.data.LARK_OAUTH_REDIRECT_URI,
    parsed.data.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL,
    parsed.data.DEEPAUTO_CODEX_UPSTREAM_API_KEY,
    parsed.data.DEEPAUTO_CODEX_MODEL,
  ];
  if (parsed.data.LARK_DYNAMIC_REACTIONS_ENABLED === 'true') {
    const pilotChat = parsed.data.LARK_BASE_CLI_CHAT_ID;
    if (
      !larkFields.every(Boolean) ||
      !pilotChat ||
      !parsed.data.LARK_ALLOWED_GROUP_CHAT_IDS?.split(',').some(
        (chatId) => chatId.trim() === pilotChat,
      )
    )
      throw new Error('Worker Lark reaction pilot configuration is incomplete');
  }
  if (
    chatFields.some(Boolean) &&
    (!larkFields.every(Boolean) || !chatFields.every(Boolean))
  ) {
    throw new Error('Worker Lark chat configuration is incomplete');
  }
  if (
    parsed.data.LARK_REPOSITORY_ANALYSIS_ENABLED === 'true' &&
    (!larkFields.every(Boolean) || !chatFields.every(Boolean))
  )
    throw new Error(
      'Worker repository analysis requires complete Lark and model configuration',
    );
  if (
    parsed.data.LARK_ATTACHMENTS_ENABLED === 'true' &&
    (!larkFields.every(Boolean) || !chatFields.every(Boolean))
  )
    throw new Error('Worker attachment configuration is incomplete');
  if (
    (parsed.data.LARK_BASE_CLI_FIELD_TABLE_URL &&
      !parsed.data.LARK_BASE_CLI_PROFILE) ||
    (parsed.data.LARK_BASE_CLI_FIELD_EDITORS_VERIFIED === 'true' &&
      !parsed.data.LARK_BASE_CLI_FIELD_TABLE_URL)
  )
    throw new Error('Worker Lark Base field pilot configuration is incomplete');
  if (parsed.data.LARK_BASE_CLI_PROFILE) {
    const pilotChat = parsed.data.LARK_BASE_CLI_CHAT_ID;
    if (
      !larkFields.every(Boolean) ||
      !chatFields.every(Boolean) ||
      !pilotChat ||
      !parsed.data.LARK_ALLOWED_GROUP_CHAT_IDS?.split(',').some(
        (chatId) => chatId.trim() === pilotChat,
      ) ||
      (parsed.data.LARK_BASE_CLI_FOLDER_EDITORS_VERIFIED === 'true' &&
        !parsed.data.LARK_BASE_CLI_FOLDER_TOKEN)
    )
      throw new Error('Worker Lark Base CLI pilot configuration is incomplete');
  }
  return parsed.data;
}

export function createCodexActionsFetch(
  request: GitHubFetch = fetch,
  timeout: (milliseconds: number) => AbortSignal = (ms) =>
    AbortSignal.timeout(ms),
): GitHubFetch {
  return (input, init) => {
    const signals = [timeout(15_000)];
    if (input instanceof Request) signals.push(input.signal);
    if (init?.signal) signals.push(init.signal);
    return request(input, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any(signals),
    });
  };
}

export function startWorkerRuntime(
  configuration: WorkerConfiguration,
  dependencies: {
    prisma?: PrismaClient;
    redis?: IORedis;
    workerId?: string;
  } = {},
): WorkerRuntime {
  const larkBaseConfiguration =
    configuration.LARK_APP_ID &&
    configuration.LARK_APP_SECRET &&
    configuration.LARK_TENANT_KEY &&
    configuration.LARK_WORKSPACE_ID &&
    configuration.LARK_TOKEN_ENCRYPTION_KEY
      ? {
          appId: configuration.LARK_APP_ID,
          appSecret: configuration.LARK_APP_SECRET,
          tenantKey: configuration.LARK_TENANT_KEY,
          workspaceId: configuration.LARK_WORKSPACE_ID,
          allowedGroupChatIds: (configuration.LARK_ALLOWED_GROUP_CHAT_IDS ?? '')
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean),
          cipher: createLarkTokenCipher(
            configuration.LARK_TOKEN_ENCRYPTION_KEY,
          ),
          repositoryId: configuration.DEEPAUTO_GITHUB_REPOSITORY_ID,
          repository: configuration.DEEPAUTO_GITHUB_REPOSITORY,
        }
      : undefined;
  const conversation = larkBaseConfiguration
    ? {
        enabled: configuration.LARK_CONVERSATION_ENABLED === 'true',
        repositoryId: larkBaseConfiguration.repositoryId,
        repository: larkBaseConfiguration.repository,
        baseRef: 'main',
        planTtlMs: configuration.LARK_PLAN_TTL_MS,
        cipher: larkBaseConfiguration.cipher,
        allowedGroupChatIds: larkBaseConfiguration.allowedGroupChatIds,
        readBase: createGitHubRepositoryBaseReader(
          {
            appId: configuration.GITHUB_APP_ID,
            installationId: configuration.GITHUB_APP_INSTALLATION_ID,
            privateKey: configuration.GITHUB_APP_PRIVATE_KEY,
          },
          larkBaseConfiguration.repository,
          larkBaseConfiguration.repositoryId,
        ),
      }
    : undefined;
  const larkConfiguration =
    larkBaseConfiguration &&
    configuration.LARK_OAUTH_REDIRECT_URI &&
    configuration.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL &&
    configuration.DEEPAUTO_CODEX_UPSTREAM_API_KEY &&
    configuration.DEEPAUTO_CODEX_MODEL
      ? {
          ...larkBaseConfiguration,
          conversation,
          repositoryAnalysis: {
            enabled: configuration.LARK_REPOSITORY_ANALYSIS_ENABLED === 'true',
            repositoryId: larkBaseConfiguration.repositoryId,
            repository: larkBaseConfiguration.repository,
            cipher: larkBaseConfiguration.cipher,
            allowedGroupChatIds: larkBaseConfiguration.allowedGroupChatIds,
            readBase: createGitHubRepositoryBaseReader(
              {
                appId: configuration.GITHUB_APP_ID,
                installationId: configuration.GITHUB_APP_INSTALLATION_ID,
                privateKey: configuration.GITHUB_APP_PRIVATE_KEY,
              },
              larkBaseConfiguration.repository,
              larkBaseConfiguration.repositoryId,
            ),
            readLatestPullRequest:
              createGitHubRepositoryLatestPullRequestReader(
                {
                  appId: configuration.GITHUB_APP_ID,
                  installationId: configuration.GITHUB_APP_INSTALLATION_ID,
                  privateKey: configuration.GITHUB_APP_PRIVATE_KEY,
                },
                larkBaseConfiguration.repository,
                larkBaseConfiguration.repositoryId,
              ),
          },
          redirectUri: configuration.LARK_OAUTH_REDIRECT_URI,
          responsesUrl: configuration.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL,
          apiKey: configuration.DEEPAUTO_CODEX_UPSTREAM_API_KEY,
          model: configuration.DEEPAUTO_CODEX_MODEL,
          baseCliPilot:
            configuration.LARK_BASE_CLI_PROFILE &&
            configuration.LARK_BASE_CLI_CHAT_ID
              ? {
                  profile: configuration.LARK_BASE_CLI_PROFILE,
                  chatId: configuration.LARK_BASE_CLI_CHAT_ID,
                  folderToken: configuration.LARK_BASE_CLI_FOLDER_TOKEN,
                  folderEditorsVerified:
                    configuration.LARK_BASE_CLI_FOLDER_EDITORS_VERIFIED ===
                    'true',
                  fieldTable: configuration.LARK_BASE_CLI_FIELD_TABLE_URL
                    ? larkBaseFieldTableFromUrl(
                        configuration.LARK_BASE_CLI_FIELD_TABLE_URL,
                      )
                    : undefined,
                  fieldEditorsVerified:
                    configuration.LARK_BASE_CLI_FIELD_EDITORS_VERIFIED ===
                    'true',
                }
              : undefined,
          botResourceTokens: (configuration.LARK_BOT_RESOURCE_TOKENS ?? '')
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean),
        }
      : undefined;
  if (
    larkConfiguration &&
    !/\/responses\/?$/.test(larkConfiguration.responsesUrl)
  ) {
    throw new Error('Worker Codex Responses URL is invalid');
  }
  const larkClient = larkBaseConfiguration
    ? createFeishuClient(larkBaseConfiguration)
    : undefined;
  const prisma =
    dependencies.prisma ?? createPrismaClient(configuration.DATABASE_URL);
  const redis =
    dependencies.redis ?? createRedisConnection(configuration.REDIS_URL);
  const githubAppCredentials = {
    appId: configuration.GITHUB_APP_ID,
    installationId: configuration.GITHUB_APP_INSTALLATION_ID,
    privateKey: configuration.GITHUB_APP_PRIVATE_KEY,
  };
  const controller = createGitHubAppWorkflowController(githubAppCredentials);
  const executor = new GitHubActionsExecutor(
    {
      repository: configuration.DEEPAUTO_GITHUB_REPOSITORY,
      repositoryId: configuration.DEEPAUTO_GITHUB_REPOSITORY_ID,
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller,
  );
  const analysisExecutor = new GitHubActionsAnalysisExecutor(
    {
      repository: configuration.DEEPAUTO_GITHUB_REPOSITORY,
      repositoryId: configuration.DEEPAUTO_GITHUB_REPOSITORY_ID,
    },
    controller,
  );
  const codexOptions = { fetch: createCodexActionsFetch() };
  const smokeExecutor = new GitHubActionsExecutor(
    {
      repository: codexSmokeRepository,
      repositoryId: codexSmokeRepositoryId,
      workflow: 'codex.yml',
      workflowRef: 'main',
    },
    createGitHubAppWorkflowController(githubAppCredentials, codexOptions),
    codexSmokeCapabilityId,
  );
  const feishuCodexExecutor = new GitHubActionsExecutor(
    {
      repository: codexSmokeRepository,
      repositoryId: codexSmokeRepositoryId,
      workflow: codexFeishuWorkflow,
      workflowRef: 'main',
    },
    createGitHubAppWorkflowController(githubAppCredentials, codexOptions),
    codexFeishuCapabilityId,
  );
  const feishuOfficeExecutor = new GitHubActionsExecutor(
    {
      repository: codexSmokeRepository,
      repositoryId: codexSmokeRepositoryId,
      workflow: codexFeishuOfficeWorkflow,
      workflowRef: 'main',
    },
    createGitHubAppWorkflowController(githubAppCredentials, codexOptions),
    codexFeishuOfficeCapabilityId,
  );
  const workerId =
    dependencies.workerId ??
    configuration.DEEPAUTO_WORKER_ID ??
    `${hostname()}-${process.pid}`;
  const executionRuntime = startGitHubActionsWorkerRuntime(
    {
      queueName: configuration.DEEPAUTO_EXECUTION_QUEUE_NAME,
      connection: redis,
      workerId,
    },
    {
      prisma,
      redis,
      githubActionsExecutor: executor,
      analysisExecutor,
      smokeExecutor,
      feishuCodexExecutor,
      feishuOfficeExecutor,
      smokeWorkspaceId: configuration.DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID,
      analysisEnabled:
        configuration.LARK_REPOSITORY_ANALYSIS_ENABLED === 'true',
      larkTrust: larkBaseConfiguration
        ? {
            appId: larkBaseConfiguration.appId,
            tenantKey: larkBaseConfiguration.tenantKey,
            workspaceId: larkBaseConfiguration.workspaceId,
            allowedGroupChatIds: larkBaseConfiguration.allowedGroupChatIds,
          }
        : undefined,
    },
  );
  const selectControlExecutor = async (executionId: string) => {
    const execution = await prisma.execution.findUnique({
      where: { id: executionId },
      select: { capabilityId: true },
    });
    if (!execution) throw new Error('Execution unavailable');
    switch (execution.capabilityId) {
      case 'repository.analyze.v1':
        return analysisExecutor;
      case codexSmokeCapabilityId:
        return smokeExecutor;
      case codexFeishuOfficeCapabilityId:
        return feishuOfficeExecutor;
      case codexFeishuCapabilityId:
        return feishuCodexExecutor;
      case null:
      case 'repository.change-pr.v1':
        return executor;
      default:
        throw new Error('Execution capability unavailable');
    }
  };
  const controlExecutor = {
    getStatus: async (request: Parameters<typeof executor.getStatus>[0]) =>
      (await selectControlExecutor(request.executionId)).getStatus(request),
    cancel: async (request: Parameters<typeof executor.cancel>[0]) =>
      (await selectControlExecutor(request.executionId)).cancel(request),
  };
  const controlRuntime = startExecutionControlWorkerRuntime(
    {
      queueName: configuration.DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME,
      connection: redis,
    },
    { prisma, redis, githubActionsExecutor: controlExecutor },
  );
  const reviewRuntime = startPrReviewRuntime(
    prisma,
    new GitHubActionsReviewExecutor(
      {
        repository: configuration.DEEPAUTO_GITHUB_REPOSITORY,
        repositoryId: configuration.DEEPAUTO_GITHUB_REPOSITORY_ID,
        workflowRef: 'main',
      },
      controller,
    ),
    {
      botUserId: configuration.GITHUB_BOT_USER_ID,
      credentials: {
        appId: configuration.GITHUB_APP_ID,
        installationId: configuration.GITHUB_APP_INSTALLATION_ID,
        privateKey: configuration.GITHUB_APP_PRIVATE_KEY,
      },
    },
  );

  const larkChatRuntime = larkBaseConfiguration
    ? startLarkChatRuntime(
        prisma,
        {
          ...(larkConfiguration ?? { ...larkBaseConfiguration, conversation }),
          reactionPilotChatId:
            configuration.LARK_DYNAMIC_REACTIONS_ENABLED === 'true'
              ? configuration.LARK_BASE_CLI_CHAT_ID
              : undefined,
          codexReceipts: configuration.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL
            ? { reactionApiKey: configuration.LARK_REACTION_DEEPSEEK_API_KEY }
            : undefined,
        },
        larkClient,
      )
    : undefined;
  const larkTaskControlRuntime =
    larkBaseConfiguration && larkClient
      ? startLarkTaskControlRuntime(
          prisma,
          { ...larkBaseConfiguration, conversation },
          larkClient,
        )
      : undefined;
  const larkProgressRuntime =
    larkBaseConfiguration && larkClient
      ? startLarkProgressRuntime(
          prisma,
          {
            ...larkBaseConfiguration,
            enabled: configuration.LARK_PROGRESS_ENABLED === 'true',
            policy: larkProgressPolicySchema.parse({
              minimumIntervalMs:
                configuration.LARK_PROGRESS_MINIMUM_INTERVAL_MS,
              chatWaitMs: configuration.LARK_PROGRESS_CHAT_WAIT_MS,
              waitingIntervalMs:
                configuration.LARK_PROGRESS_WAITING_INTERVAL_MS,
              maximumNotifications:
                configuration.LARK_PROGRESS_MAXIMUM_NOTIFICATIONS,
              workspacePerMinute:
                configuration.LARK_PROGRESS_WORKSPACE_PER_MINUTE,
            }),
          },
          larkClient,
          controlExecutor,
        )
      : undefined;

  const attachmentRuntime =
    larkConfiguration && larkClient
      ? startLarkAttachmentRuntime(
          prisma,
          {
            ...larkConfiguration,
            enabled: configuration.LARK_ATTACHMENTS_ENABLED === 'true',
            policy: attachmentPolicySchema.parse({
              enabled: configuration.LARK_ATTACHMENTS_ENABLED === 'true',
              storageRoot: configuration.DEEPAUTO_ARTIFACT_STORAGE_ROOT,
            }),
          },
          larkClient,
        )
      : undefined;

  return createWorkerRuntime(
    executionRuntime,
    controlRuntime,
    reviewRuntime,
    larkClient
      ? {
          async close() {
            await attachmentRuntime?.close();
            if (larkChatRuntime) await larkChatRuntime.close();
            else larkClient.close();
          },
        }
      : undefined,
    larkTaskControlRuntime,
    larkProgressRuntime,
    prisma,
    redis,
  );
}

function createWorkerRuntime(
  executionRuntime: GitHubActionsWorkerRuntime,
  controlRuntime: ExecutionControlWorkerRuntime,
  reviewRuntime: { close(): Promise<void> },
  larkRuntime: LarkChatRuntime | undefined,
  larkTaskControlRuntime: { close(): Promise<void> } | undefined,
  larkProgressRuntime: { close(): Promise<void> } | undefined,
  prisma: PrismaClient,
  redis: IORedis,
): WorkerRuntime {
  let closed = false;

  return {
    async close() {
      if (closed) return;
      closed = true;
      await larkProgressRuntime?.close();
      await larkTaskControlRuntime?.close();
      await larkRuntime?.close();
      await reviewRuntime.close();
      await controlRuntime.close();
      await executionRuntime.close();
      await redis.quit();
      await prisma.$disconnect();
    },
  };
}
