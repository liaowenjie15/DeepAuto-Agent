import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import {
  createLarkTokenCipher,
  createPrismaClient,
  createRedisConnection,
  type PrismaClient,
} from '@deepauto/db';
import { createGitHubAppWorkflowController } from '@deepauto/github';
import { createFeishuClient } from '@deepauto/lark';
import {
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
import {
  type LarkChatRuntime,
  startLarkChatRuntime,
} from './lark-chat-runtime';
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
  LARK_APP_ID: optionalText,
  LARK_APP_SECRET: optionalText,
  LARK_TENANT_KEY: optionalText,
  LARK_WORKSPACE_ID: optionalText,
  LARK_OAUTH_REDIRECT_URI: optionalText,
  LARK_TOKEN_ENCRYPTION_KEY: optionalText,
  LARK_BOT_RESOURCE_TOKENS: optionalText,
  DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL: optionalText,
  DEEPAUTO_CODEX_UPSTREAM_API_KEY: optionalText,
  DEEPAUTO_CODEX_MODEL: optionalText,
});

export type WorkerConfiguration = z.infer<typeof workerConfigurationSchema>;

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
  const larkFields = [
    parsed.data.LARK_APP_ID,
    parsed.data.LARK_APP_SECRET,
    parsed.data.LARK_TENANT_KEY,
    parsed.data.LARK_WORKSPACE_ID,
    parsed.data.LARK_OAUTH_REDIRECT_URI,
    parsed.data.LARK_TOKEN_ENCRYPTION_KEY,
    parsed.data.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL,
    parsed.data.DEEPAUTO_CODEX_UPSTREAM_API_KEY,
    parsed.data.DEEPAUTO_CODEX_MODEL,
  ];
  if (larkFields.some(Boolean) && !larkFields.every(Boolean)) {
    throw new Error('Worker Lark configuration is incomplete');
  }
  return parsed.data;
}

export function startWorkerRuntime(
  configuration: WorkerConfiguration,
  dependencies: {
    prisma?: PrismaClient;
    redis?: IORedis;
    workerId?: string;
  } = {},
): WorkerRuntime {
  const larkConfiguration =
    configuration.LARK_APP_ID &&
    configuration.LARK_APP_SECRET &&
    configuration.LARK_TENANT_KEY &&
    configuration.LARK_WORKSPACE_ID &&
    configuration.LARK_OAUTH_REDIRECT_URI &&
    configuration.LARK_TOKEN_ENCRYPTION_KEY &&
    configuration.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL &&
    configuration.DEEPAUTO_CODEX_UPSTREAM_API_KEY &&
    configuration.DEEPAUTO_CODEX_MODEL
      ? {
          appId: configuration.LARK_APP_ID,
          appSecret: configuration.LARK_APP_SECRET,
          tenantKey: configuration.LARK_TENANT_KEY,
          workspaceId: configuration.LARK_WORKSPACE_ID,
          redirectUri: configuration.LARK_OAUTH_REDIRECT_URI,
          cipher: createLarkTokenCipher(
            configuration.LARK_TOKEN_ENCRYPTION_KEY,
          ),
          responsesUrl: configuration.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL,
          apiKey: configuration.DEEPAUTO_CODEX_UPSTREAM_API_KEY,
          model: configuration.DEEPAUTO_CODEX_MODEL,
          botResourceTokens: (configuration.LARK_BOT_RESOURCE_TOKENS ?? '')
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean),
          repositoryId: configuration.DEEPAUTO_GITHUB_REPOSITORY_ID,
          repository: configuration.DEEPAUTO_GITHUB_REPOSITORY,
        }
      : undefined;
  if (
    larkConfiguration &&
    !/\/responses\/?$/.test(larkConfiguration.responsesUrl)
  ) {
    throw new Error('Worker Codex Responses URL is invalid');
  }
  const larkClient = larkConfiguration
    ? createFeishuClient(larkConfiguration)
    : undefined;
  const prisma =
    dependencies.prisma ?? createPrismaClient(configuration.DATABASE_URL);
  const redis =
    dependencies.redis ?? createRedisConnection(configuration.REDIS_URL);
  const controller = createGitHubAppWorkflowController({
    appId: configuration.GITHUB_APP_ID,
    installationId: configuration.GITHUB_APP_INSTALLATION_ID,
    privateKey: configuration.GITHUB_APP_PRIVATE_KEY,
  });
  const executor = new GitHubActionsExecutor(
    {
      repository: configuration.DEEPAUTO_GITHUB_REPOSITORY,
      repositoryId: configuration.DEEPAUTO_GITHUB_REPOSITORY_ID,
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller,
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
      larkTrust: larkConfiguration
        ? {
            appId: larkConfiguration.appId,
            tenantKey: larkConfiguration.tenantKey,
            workspaceId: larkConfiguration.workspaceId,
          }
        : undefined,
    },
  );
  const controlRuntime = startExecutionControlWorkerRuntime(
    {
      queueName: configuration.DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME,
      connection: redis,
    },
    { prisma, redis, githubActionsExecutor: executor },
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

  const larkRuntime = larkConfiguration
    ? startLarkChatRuntime(prisma, larkConfiguration, larkClient)
    : undefined;

  return createWorkerRuntime(
    executionRuntime,
    controlRuntime,
    reviewRuntime,
    larkRuntime,
    prisma,
    redis,
  );
}

function createWorkerRuntime(
  executionRuntime: GitHubActionsWorkerRuntime,
  controlRuntime: ExecutionControlWorkerRuntime,
  reviewRuntime: { close(): Promise<void> },
  larkRuntime: LarkChatRuntime | undefined,
  prisma: PrismaClient,
  redis: IORedis,
): WorkerRuntime {
  let closed = false;

  return {
    async close() {
      if (closed) return;
      closed = true;
      await larkRuntime?.close();
      await reviewRuntime.close();
      await controlRuntime.close();
      await executionRuntime.close();
      await redis.quit();
      await prisma.$disconnect();
    },
  };
}
