import {
  codexFeishuCallbackSchema,
  codexFeishuCapabilityId,
  codexFeishuOfficeCallbackSchema,
  codexFeishuOfficeCapabilityId,
  codexFeishuRunAttempt,
  codexSmokeCallbackSchema,
  codexSmokeCapabilityId,
  codexSmokeRunAttempt,
  defaultExecutionCapabilityId,
  executionEventSchema,
  executionProgressRequestSchema,
  executionResultSchema,
  larkOfficeCommandSchema,
  prReviewResultSchema,
} from '@deepauto/contracts';
import {
  acceptCodexFeishuCallback,
  acceptCodexSmokeCallback,
  acceptExecutionCallbackByExecutionId,
  acceptExecutionProgress,
  acceptPrReviewCallback,
  bindExecutionToExternalRun,
  claimCommentDelivery,
  consumeExecutionBootstrapCapability,
  consumeGitHubOAuthState,
  consumeLarkOAuthState,
  consumePrReviewBootstrap,
  type ExecutionRunIdentity,
  failPrReviewRun,
  getActiveExecutionBootstrap,
  getActivePrReviewRun,
  type LarkTokenCipher,
  type PrismaClient,
  saveGitHubIdentityBinding,
  saveLarkUserConnection,
} from '@deepauto/db';
import {
  deepAutoReceiptMarker,
  type GitHubActionsOidcClaims,
  type GitHubActionsOidcTokenVerifier,
  type GitHubActionsOidcTrustPolicy,
  type GitHubIssueCommentPublisher,
  type GitHubOAuthProvider,
  type GitHubPullRequestInspector,
  type GitHubPullRequestReviewReader,
  type GitHubRepositoryPermissionReader,
  getGitHubIssueCommentReceiptTarget,
  getGitHubPullRequestReviewCommentReceiptTarget,
  hasGitHubCodePermission,
  isGitHubIssueCommentFromActor,
  isGitHubPullRequestReviewCommentFromActor,
  issueExecutionProxyToken,
  issuePrReviewProxyToken,
  normalizeGitHubIssueComment,
  normalizeGitHubPullRequestReviewComment,
  verifyExecutionProxyToken,
  verifyGitHubActionsOidcToken,
  verifyGitHubWebhookSignature,
  verifyPrReviewProxyToken,
} from '@deepauto/github';
import type { createLarkOAuthProvider } from '@deepauto/lark';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  type ArtifactGatewayConfiguration,
  mountArtifactRoutes,
} from './artifact-routes';
import {
  dispatchExecutionControl,
  dispatchInboundInvocation,
  dispatchPrReviewInvocation,
  type InboundInvocationAdmission,
  type PilotAdmissionProvider,
} from './dispatcher';
import {
  executionControlReceipt,
  hasGitHubExecutionControlPrefix,
  parseGitHubExecutionControlCommand,
} from './execution-control-command';
import { matchesWorkflowTrustPolicy } from './execution-identity';
import { admitGitHubAutomationComment } from './github-automation-ingress';
import {
  createLarkOfficeService,
  type LarkOfficeServiceConfiguration,
} from './lark-office-routes';
import {
  type AnalysisGatewayConfiguration,
  mountRepositoryAnalysisRoutes,
} from './repository-analysis-routes';

const executionCallbackSchema = z.object({
  attemptId: z.string().trim().min(1),
  result: executionResultSchema,
  events: z.array(executionEventSchema),
});

const executionBootstrapSchema = z.object({
  commentTargetVersion: z.literal(1).optional(),
  capability: z.string().trim().min(43).max(128),
});
const prReviewCallbackSchema = z.union([
  z.object({ result: prReviewResultSchema }),
  z.object({ workflowFailure: z.literal(true) }),
]);

const codexProxyConfigurationSchema = z.object({
  publicBaseUrl: z.url().refine((value) => value.startsWith('https://'), {
    message: 'Codex proxy public URL must use HTTPS',
  }),
  upstreamResponsesUrl: z
    .url()
    .refine((value) => value.startsWith('https://'), {
      message: 'Codex upstream URL must use HTTPS',
    }),
  upstreamApiKey: z.string().trim().min(1),
  model: z.string().trim().min(1),
  sessionTokenSecret: z.string().min(32),
  sessionTtlMilliseconds: z
    .number()
    .int()
    .positive()
    .max(60 * 60 * 1000)
    .optional(),
});

const maximumCodexRequestBytes = 1024 * 1024;
const defaultCodexSessionTtlMilliseconds = 45 * 60 * 1000;

type CodexProxyFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

type CodexProxyConfiguration = z.input<typeof codexProxyConfigurationSchema> & {
  fetch?: CodexProxyFetch;
};

export type GitHubActionsGatewayConfiguration = {
  oidcTrustPolicy: GitHubActionsOidcTrustPolicy;
  verifyOidcToken?: GitHubActionsOidcTokenVerifier;
};

export type GatewayExecutionService = {
  consumeExecutionBootstrapCapability: typeof consumeExecutionBootstrapCapability;
  bindExecutionToExternalRun: typeof bindExecutionToExternalRun;
  getActiveExecutionBootstrap: typeof getActiveExecutionBootstrap;
  acceptExecutionCallbackByExecutionId: typeof acceptExecutionCallbackByExecutionId;
  acceptCodexSmokeCallback?: typeof acceptCodexSmokeCallback;
  acceptCodexFeishuCallback?: typeof acceptCodexFeishuCallback;
};

export type GitHubCommentReceiptPublisher = GitHubIssueCommentPublisher;

export type SmokeProxyResponse = {
  event: 'smoke_proxy_response';
  executionId: string;
  status: number;
  streamRequested: boolean;
  isEventStream: boolean;
  durationMs: number;
};

export type GatewayConfiguration = {
  prisma: PrismaClient;
  attachments?: ArtifactGatewayConfiguration;
  repositoryAnalysis?: Omit<AnalysisGatewayConfiguration, 'prisma'>;
  githubWebhookSecret: string;
  githubWorkspaceId: string;
  githubBotMention: string;
  githubBotUserId?: string;
  githubPullRequestInspector?: GitHubPullRequestInspector;
  githubCodePermissionReader?: GitHubRepositoryPermissionReader;
  githubPullRequestReviewReader?: GitHubPullRequestReviewReader;
  githubActions?: GitHubActionsGatewayConfiguration;
  executionProgressEnabled?: boolean;
  githubReviewActions?: GitHubActionsGatewayConfiguration;
  githubReviewReadTokenProvider?: {
    issue(repository: string): Promise<{ token: string; expiresAt: Date }>;
  };
  githubCommentReceiptPublisher?: GitHubCommentReceiptPublisher;
  codexProxy?: CodexProxyConfiguration;
  codexSmoke?: GitHubActionsGatewayConfiguration & {
    workspaceId: string;
    proxy: CodexProxyConfiguration;
    trace?: (event: SmokeProxyResponse) => void;
  };
  codexFeishu?: GitHubActionsGatewayConfiguration & {
    scope: NonNullable<ExecutionRunIdentity['feishu']>;
    proxy: CodexProxyConfiguration;
  };
  codexFeishuOffice?: NonNullable<GatewayConfiguration['codexFeishu']> & {
    service: LarkOfficeServiceConfiguration;
  };
  pilotAdmission?: PilotAdmissionProvider;
  executionService?: GatewayExecutionService;
  now?: () => Date;
  githubAutomation?: {
    repository: string;
    repositoryId: string;
    permissionReader: GitHubRepositoryPermissionReader;
  };
  githubOAuth?: {
    provider: GitHubOAuthProvider;
  };
  larkOAuth?: {
    workspaceId?: string;
    tenantKey: string;
    appId: string;
    provider: ReturnType<typeof createLarkOAuthProvider>;
    cipher: LarkTokenCipher;
  };
};

function bearerToken(value: string | undefined): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(value ?? '');
  return match?.[1]?.trim() || null;
}

function isPrReviewCommand(instruction: string): boolean {
  return /^(?:review(?:\s+(?:pr|pull request))?|审查(?:\s*PR)?)$/i.test(
    instruction.trim(),
  );
}

async function verifyActionsRequest(
  authorization: string | undefined,
  configuration: GitHubActionsGatewayConfiguration,
): Promise<GitHubActionsOidcClaims | null> {
  const token = bearerToken(authorization);
  if (!token) return null;

  try {
    return await verifyGitHubActionsOidcToken(
      token,
      configuration.oidcTrustPolicy,
      configuration.verifyOidcToken,
    );
  } catch {
    return null;
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function configuredCodexProxy(configuration: CodexProxyConfiguration) {
  return codexProxyConfigurationSchema.parse(configuration);
}

function questionProxyError(status = 502, mediaType?: string) {
  // A 304 cannot carry JSON, and a network error can have status 0.
  const usableStatus = status >= 300 && status !== 304 && status <= 599;
  return Response.json(
    { error: 'Codex upstream is unavailable' },
    {
      status: usableStatus ? status : 502,
      headers: {
        'cache-control': 'no-store',
        'content-type':
          mediaType === 'application/problem+json'
            ? 'application/problem+json'
            : 'application/json',
      },
    },
  );
}

async function readBoundedJson(request: Request, maximumBytes: number) {
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) return undefined;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createGatewayApp(configuration: GatewayConfiguration) {
  if (
    configuration.githubActions &&
    !matchesWorkflowTrustPolicy(
      defaultExecutionCapabilityId,
      configuration.githubActions.oidcTrustPolicy,
    )
  )
    throw new Error('GitHub code workflow OIDC policy is invalid');
  if (configuration.githubReviewActions) {
    const policy = configuration.githubReviewActions.oidcTrustPolicy;
    if (
      policy.workflowRef !==
        `${policy.repository}/.github/workflows/deepauto-review.yml@refs/heads/main` ||
      policy.ref !== 'refs/heads/main' ||
      policy.eventName !== 'workflow_dispatch'
    ) {
      throw new Error('GitHub review workflow OIDC policy is invalid');
    }
  }
  const smoke = configuration.codexSmoke;
  const feishu = configuration.codexFeishu;
  const office = configuration.codexFeishuOffice;
  if (smoke) {
    const policy = smoke.oidcTrustPolicy;
    if (
      !smoke.workspaceId.trim() ||
      !matchesWorkflowTrustPolicy(codexSmokeCapabilityId, policy) ||
      configuration.githubActions?.oidcTrustPolicy.workflowRef ===
        policy.workflowRef
    ) {
      throw new Error('GitHub Codex smoke workflow OIDC policy is invalid');
    }
  }
  if (feishu) {
    const policy = feishu.oidcTrustPolicy;
    const { workspaceId, appId, tenantKey } = feishu.scope;
    if (
      ![workspaceId, appId, tenantKey].every(
        (value) => typeof value === 'string' && value.trim(),
      ) ||
      !matchesWorkflowTrustPolicy(codexFeishuCapabilityId, policy) ||
      configuration.githubActions?.oidcTrustPolicy.workflowRef ===
        policy.workflowRef
    )
      throw new Error('GitHub Feishu Codex workflow OIDC policy is invalid');
  }
  if (office) {
    const policy = office.oidcTrustPolicy;
    const pilot = office.service.pilot;
    if (
      office.scope.office?.memberId !== pilot.memberId ||
      office.scope.office?.groupChatId !== pilot.groupChatId ||
      !matchesWorkflowTrustPolicy(codexFeishuOfficeCapabilityId, policy) ||
      configuration.githubActions?.oidcTrustPolicy.workflowRef ===
        policy.workflowRef
    )
      throw new Error('GitHub Feishu Office workflow OIDC policy is invalid');
  }
  const app = new Hono();
  const executionService: GatewayExecutionService =
    configuration.executionService ??
    ({
      getActiveExecutionBootstrap,
      bindExecutionToExternalRun,
      consumeExecutionBootstrapCapability,
      acceptExecutionCallbackByExecutionId,
    } satisfies GatewayExecutionService);
  const codexProxy = configuration.codexProxy
    ? configuredCodexProxy(configuration.codexProxy)
    : undefined;
  const smokeProxy = smoke && configuredCodexProxy(smoke.proxy);
  const feishuProxy = feishu && configuredCodexProxy(feishu.proxy);
  const officeProxy = office && configuredCodexProxy(office.proxy);
  const officeService =
    office &&
    officeProxy &&
    createLarkOfficeService(
      configuration.prisma,
      office.service,
      office.scope,
      { ...officeProxy, fetch: office.proxy.fetch },
    );
  const signingProxy = codexProxy ?? smokeProxy ?? feishuProxy ?? officeProxy;
  if (
    [codexProxy, smokeProxy, feishuProxy, officeProxy].some(
      (proxy) =>
        proxy && proxy.sessionTokenSecret !== signingProxy?.sessionTokenSecret,
    )
  ) {
    throw new Error(
      'Codex proxy session signing configuration is inconsistent',
    );
  }

  async function workflowRun(
    authorization: string | undefined,
  ): Promise<ExecutionRunIdentity | null> {
    const codeClaims =
      configuration.githubActions &&
      (await verifyActionsRequest(authorization, configuration.githubActions));
    const smokeClaims =
      !codeClaims &&
      smoke &&
      (await verifyActionsRequest(authorization, smoke));
    const feishuClaims =
      !codeClaims &&
      !smokeClaims &&
      feishu &&
      (await verifyActionsRequest(authorization, feishu));
    const officeClaims =
      !codeClaims &&
      !smokeClaims &&
      !feishuClaims &&
      office &&
      (await verifyActionsRequest(authorization, office));
    const claims = codeClaims || smokeClaims || feishuClaims || officeClaims;
    if (
      !claims ||
      !/^[1-9]\d*$/.test(String(claims.run_id)) ||
      !Number.isSafeInteger(Number(claims.run_id)) ||
      (smokeClaims && claims.run_attempt !== codexSmokeRunAttempt) ||
      ((feishuClaims || officeClaims) &&
        claims.run_attempt !== codexFeishuRunAttempt)
    )
      return null;

    return {
      externalRunId: BigInt(claims.run_id),
      externalRunAttempt: claims.run_attempt,
      ...(codeClaims
        ? { codeRepositoryId: String(codeClaims.repository_id) }
        : {}),
      smokeWorkspaceId: smokeClaims ? smoke?.workspaceId : undefined,
      ...(officeClaims
        ? { feishu: office?.scope }
        : feishuClaims
          ? { feishu: feishu?.scope }
          : {}),
    };
  }

  if (configuration.attachments)
    mountArtifactRoutes(app, configuration.prisma, configuration.attachments);
  if (configuration.repositoryAnalysis)
    mountRepositoryAnalysisRoutes(app, {
      ...configuration.repositoryAnalysis,
      prisma: configuration.prisma,
    });

  app.get('/healthz', (context) => context.json({ status: 'ok' }));

  app.get('/callback', async (context) => {
    if (!configuration.larkOAuth) return context.notFound();
    const code = context.req.query('code');
    const state = context.req.query('state');
    if (!code || code.length > 256 || !state || state.length > 128) {
      return context.text(
        'Authorization failed. Return to Feishu and retry.',
        400,
      );
    }
    const oauth = configuration.larkOAuth;
    try {
      const claimed = await consumeLarkOAuthState(
        configuration.prisma,
        state,
        oauth.tenantKey,
      );
      if (!claimed) {
        return context.text(
          'Authorization failed. Return to Feishu and retry.',
          400,
        );
      }
      const tokens = await oauth.provider.exchangeCode(code);
      const identity = await oauth.provider.getIdentity(tokens.accessToken);
      const saved = await saveLarkUserConnection(configuration.prisma, {
        state: claimed,
        appId: oauth.appId,
        openId: identity.openId,
        tenantKey: identity.tenantKey,
        tokens,
        cipher: oauth.cipher,
      });
      if (!saved) {
        return context.text(
          'Authorization failed. Return to Feishu and retry.',
          400,
        );
      }
      return context.text('Authorization completed. Return to Feishu.');
    } catch {
      return context.text(
        'Authorization failed. Return to Feishu and retry.',
        400,
      );
    }
  });

  app.get('/github/oauth/callback', async (context) => {
    if (!configuration.githubOAuth) return context.notFound();
    const code = context.req.query('code');
    const state = context.req.query('state');
    if (!code || code.length > 256 || !state || state.length > 128) {
      return context.text(
        'GitHub authorization failed. Return to Feishu and retry.',
        400,
      );
    }
    try {
      const claimed = await consumeGitHubOAuthState(
        configuration.prisma,
        state,
        configuration.now?.(),
      );
      if (!claimed) {
        return context.text(
          'GitHub authorization failed. Return to Feishu and retry.',
          400,
        );
      }
      const identity =
        await configuration.githubOAuth.provider.completeAuthorization(code);
      const saved = await saveGitHubIdentityBinding(configuration.prisma, {
        state: claimed,
        githubUserId: identity.userId,
        githubLogin: identity.login,
        now: configuration.now?.(),
      });
      if (!saved) {
        return context.text(
          'GitHub authorization failed. Return to Feishu and retry.',
          400,
        );
      }
      return context.text('GitHub authorization completed. Return to Feishu.');
    } catch {
      return context.text(
        'GitHub authorization failed. Return to Feishu and retry.',
        400,
      );
    }
  });

  app.post('/github/webhooks', async (context) => {
    const rawBody = await context.req.text();
    if (
      !verifyGitHubWebhookSignature(
        rawBody,
        context.req.header('x-hub-signature-256') ?? null,
        configuration.githubWebhookSecret,
      )
    ) {
      return context.json({ error: 'invalid signature' }, 401);
    }

    const githubEvent = context.req.header('x-github-event');
    if (
      githubEvent !== 'issue_comment' &&
      githubEvent !== 'pull_request_review_comment'
    ) {
      return context.json({ status: 'ignored' }, 202);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return context.json({ error: 'invalid JSON' }, 400);
    }

    const deliveryId = context.req.header('x-github-delivery');
    if (!deliveryId) return context.json({ error: 'missing delivery ID' }, 400);
    const isBotComment = configuration.githubBotUserId
      ? githubEvent === 'issue_comment'
        ? isGitHubIssueCommentFromActor(payload, configuration.githubBotUserId)
        : isGitHubPullRequestReviewCommentFromActor(
            payload,
            configuration.githubBotUserId,
          )
      : false;
    if (isBotComment) return context.json({ status: 'ignored' }, 202);

    const normalizationInput = {
      workspaceId: configuration.githubWorkspaceId,
      deliveryId,
      receivedAt: new Date().toISOString(),
      botMention: configuration.githubBotMention,
    };
    const invocation =
      githubEvent === 'issue_comment'
        ? normalizeGitHubIssueComment(payload, normalizationInput)
        : normalizeGitHubPullRequestReviewComment(payload, normalizationInput);
    const receiptTarget =
      githubEvent === 'issue_comment'
        ? getGitHubIssueCommentReceiptTarget(payload)
        : getGitHubPullRequestReviewCommentReceiptTarget(payload);
    if (
      !configuration.githubAutomation &&
      invocation &&
      isPrReviewCommand(invocation.instruction)
    ) {
      const result = await dispatchPrReviewInvocation(
        configuration.prisma,
        invocation,
        receiptTarget
          ? {
              repository: receiptTarget.repository,
              pullRequestNumber: receiptTarget.issueNumber,
            }
          : null,
        configuration.githubPullRequestReviewReader,
        configuration.pilotAdmission,
      );
      return context.json(
        result,
        result.status === 'unauthorized'
          ? 403
          : result.status === 'unavailable'
            ? 503
            : 202,
      );
    }
    const command = invocation
      ? parseGitHubExecutionControlCommand(invocation.instruction)
      : null;
    if (
      invocation &&
      !command &&
      hasGitHubExecutionControlPrefix(invocation.instruction)
    ) {
      return context.json({ status: 'ignored' }, 202);
    }
    if (command) {
      const result = await dispatchExecutionControl(
        configuration.prisma,
        invocation,
        command,
      );
      if (result.status !== 'controlled') {
        return context.json(
          result,
          result.status === 'unauthorized' ? 403 : 202,
        );
      }

      const receipt = executionControlReceipt(result.result);
      if (receiptTarget && configuration.githubCommentReceiptPublisher) {
        await configuration.githubCommentReceiptPublisher.publish({
          ...receiptTarget,
          body: `${receipt}\n\n${deepAutoReceiptMarker}`,
        });
      }
      return context.json({ status: 'controlled', receipt }, 202);
    }

    if (configuration.githubAutomation) {
      const automation = await admitGitHubAutomationComment(
        configuration.prisma,
        invocation,
        receiptTarget,
        {
          workspaceId: configuration.githubWorkspaceId,
          repository: configuration.githubAutomation.repository,
          repositoryId: configuration.githubAutomation.repositoryId,
          permissionReader: configuration.githubAutomation.permissionReader,
          pullRequestInspector: configuration.githubPullRequestInspector,
          receiptPublisher: configuration.githubCommentReceiptPublisher,
        },
      );
      if (automation) {
        return context.json(
          automation,
          automation.status === 'unauthorized' ? 403 : 202,
        );
      }
    }

    const commentAdmission: InboundInvocationAdmission | undefined =
      invocation?.source === 'github'
        ? async (request, authorized) => {
            if (!receiptTarget) {
              return {
                accepted: false as const,
                reason: 'pull_request_inspection_unavailable',
              };
            }
            if (request.anchor !== 'issue') {
              if (!configuration.githubPullRequestInspector)
                return {
                  accepted: false as const,
                  reason: 'pull_request_inspection_unavailable',
                };
              try {
                const pullRequest =
                  await configuration.githubPullRequestInspector.inspect({
                    repository: receiptTarget.repository,
                    pullRequestNumber: receiptTarget.issueNumber,
                  });
                if (pullRequest.isFork)
                  return {
                    accepted: false as const,
                    reason: 'fork_pull_request',
                    isFork: true,
                  };
              } catch {
                return {
                  accepted: false as const,
                  reason: 'pull_request_inspection_failed',
                };
              }
            }
            const member = await configuration.prisma.workspaceMember.findFirst(
              {
                where: {
                  id: authorized.actorId,
                  workspaceId: authorized.workspaceId,
                  active: true,
                  githubUserId: request.providerActorId,
                },
                select: { githubLogin: true },
              },
            );
            const permitted = await hasGitHubCodePermission(
              configuration.githubCodePermissionReader,
              {
                repository: receiptTarget.repository,
                repositoryId: request.repositoryId,
                githubUserId: request.providerActorId,
                githubLogin: member?.githubLogin,
              },
            );
            return permitted
              ? { accepted: true as const }
              : {
                  accepted: false as const,
                  reason: 'repository_permission_denied',
                };
          }
        : undefined;
    const result = await dispatchInboundInvocation(
      configuration.prisma,
      invocation,
      configuration.pilotAdmission,
      commentAdmission,
    );
    return context.json(result, result.status === 'unauthorized' ? 403 : 202);
  });

  app.post(
    '/github/actions/executions/:executionId/progress',
    async (context) => {
      if (
        !configuration.executionProgressEnabled ||
        !configuration.githubActions
      )
        return context.notFound();
      const claims = await verifyActionsRequest(
        context.req.header('authorization'),
        {
          ...configuration.githubActions,
          oidcTrustPolicy: {
            ...configuration.githubActions.oidcTrustPolicy,
            audience: 'deepauto-execution-progress-v1',
          },
        },
      );
      if (!claims) return context.json({ error: 'unauthorized' }, 401);
      const length = context.req.header('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > 1024))
        return context.json({ error: 'invalid payload' }, 413);
      const reader = context.req.raw.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader) {
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > 1024) {
              await reader.cancel();
              return context.json({ error: 'invalid payload' }, 413);
            }
            chunks.push(part.value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const raw = new TextDecoder().decode(bytes);
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        return context.json({ error: 'invalid payload' }, 400);
      }
      const request = executionProgressRequestSchema.safeParse(data);
      if (!request.success)
        return context.json({ error: 'invalid payload' }, 400);
      const result = await acceptExecutionProgress(configuration.prisma, {
        executionId: context.req.param('executionId'),
        externalRunId: BigInt(claims.run_id),
        externalRunAttempt: claims.run_attempt,
        request: request.data,
        now: configuration.now?.(),
        repositoryId: configuration.githubActions.oidcTrustPolicy.repositoryId,
      });
      return context.json(
        { status: result },
        result === 'rejected' ? 409 : 202,
      );
    },
  );

  app.post(
    '/github/actions/executions/:executionId/bootstrap',
    async (context) => {
      if (!configuration.githubActions && !smoke && !feishu && !office) {
        return context.json(
          { error: 'GitHub Actions execution is not configured' },
          404,
        );
      }
      const run = await workflowRun(context.req.header('authorization'));
      if (!run) {
        return context.json(
          { error: 'invalid GitHub Actions OIDC token' },
          401,
        );
      }
      const body = executionBootstrapSchema.safeParse(
        await readBoundedJson(context.req.raw, 1024),
      );
      if (!body.success)
        return context.json({ error: 'invalid bootstrap payload' }, 400);
      if (
        !(await executionService.consumeExecutionBootstrapCapability(
          configuration.prisma,
          context.req.param('executionId'),
          body.data.capability,
          run.externalRunId,
          run.externalRunAttempt,
          configuration.now?.(),
          run.feishu
            ? { feishu: run.feishu }
            : run.smokeWorkspaceId
              ? { smokeWorkspaceId: run.smokeWorkspaceId }
              : run.codeRepositoryId
                ? { codeRepositoryId: run.codeRepositoryId }
                : undefined,
        ))
      ) {
        return context.json({ error: 'execution is unavailable' }, 404);
      }

      const bootstrap = await executionService.getActiveExecutionBootstrap(
        configuration.prisma,
        context.req.param('executionId'),
        configuration.now?.(),
        configuration.larkOAuth?.cipher,
        run,
        undefined,
        configuration.larkOAuth,
      );
      // 旧工作流只会创建新 PR，不能接受带独立交付授权的评论任务。
      if (
        !bootstrap ||
        (bootstrap.commentDelivery && body.data.commentTargetVersion !== 1)
      )
        return context.json({ error: 'execution is unavailable' }, 404);

      const payload = run.feishu?.office
        ? await officeService?.bootstrap(
            bootstrap.executionId,
            bootstrap.attemptId,
            run,
          )
        : bootstrap;
      if (!payload)
        return context.json({ error: 'execution is unavailable' }, 404);
      context.header('Cache-Control', 'no-store');
      return context.json(payload);
    },
  );

  app.post(
    '/github/actions/executions/:executionId/comment-delivery',
    async (context) => {
      const run = await workflowRun(context.req.header('authorization'));
      const trust = configuration.githubActions?.oidcTrustPolicy;
      const lark = configuration.larkOAuth;
      if (
        !run?.codeRepositoryId ||
        !trust ||
        run.codeRepositoryId !== trust.repositoryId ||
        !lark?.workspaceId
      )
        return context.json({ error: 'delivery unavailable' }, 403);
      const target = await claimCommentDelivery(
        configuration.prisma,
        {
          repository: trust.repository,
          repositoryId: trust.repositoryId,
          workspaceId: lark.workspaceId,
          tenantKey: lark.tenantKey,
          appId: lark.appId,
        },
        {
          executionId: context.req.param('executionId'),
          externalRunId: run.externalRunId,
          externalRunAttempt: run.externalRunAttempt,
        },
        (identity) =>
          hasGitHubCodePermission(
            configuration.githubCodePermissionReader,
            identity,
          ),
      );
      if (!target) return context.json({ error: 'delivery unavailable' }, 403);
      context.header('Cache-Control', 'no-store');
      return context.json(target);
    },
  );

  app.post(
    '/github/actions/executions/:executionId/codex/session',
    async (context) => {
      if (!signingProxy) {
        return context.json({ error: 'Codex proxy is not configured' }, 404);
      }
      const run = await workflowRun(context.req.header('authorization'));
      if (!run) {
        return context.json(
          { error: 'invalid GitHub Actions OIDC token' },
          401,
        );
      }

      const proxy = run.feishu
        ? run.feishu.office
          ? officeProxy
          : feishuProxy
        : run.smokeWorkspaceId
          ? smokeProxy
          : codexProxy;
      if (!proxy) {
        return context.json({ error: 'Codex proxy is not configured' }, 404);
      }
      const now = configuration.now?.() ?? new Date();
      const executionId = context.req.param('executionId');
      const bootstrap = await executionService.getActiveExecutionBootstrap(
        configuration.prisma,
        executionId,
        now,
        configuration.larkOAuth?.cipher,
        run,
        undefined,
        configuration.larkOAuth,
      );
      if (!bootstrap)
        return context.json({ error: 'execution is unavailable' }, 404);

      if (
        run.feishu?.office &&
        !(await officeService?.bootstrap(executionId, bootstrap.attemptId, run))
      )
        return context.json({ error: 'execution is unavailable' }, 404);

      const expiresAt = new Date(
        now.getTime() +
          (proxy.sessionTtlMilliseconds ?? defaultCodexSessionTtlMilliseconds),
      );
      const boundRun = {
        runId: run.externalRunId.toString(),
        runAttempt: run.externalRunAttempt,
      };
      const accessToken = await issueExecutionProxyToken({
        executionId,
        expiresAt,
        secret: proxy.sessionTokenSecret,
        now,
        smokeRun: run.smokeWorkspaceId ? boundRun : undefined,
        feishuRun: run.feishu && !run.feishu.office ? boundRun : undefined,
        officeRun: run.feishu?.office
          ? { ...boundRun, attemptId: bootstrap.attemptId }
          : undefined,
      });
      context.header('Cache-Control', 'no-store');
      return context.json({
        baseUrl: proxy.publicBaseUrl,
        ...(run.smokeWorkspaceId || run.feishu ? { model: proxy.model } : {}),
        accessToken,
        expiresAt: expiresAt.toISOString(),
      });
    },
  );

  app.post(
    '/github/actions/pr-reviews/:executionId/bootstrap',
    async (context) => {
      if (!configuration.githubReviewActions) return context.notFound();
      const claims = await verifyActionsRequest(
        context.req.header('authorization'),
        configuration.githubReviewActions,
      );
      if (!claims)
        return context.json(
          { error: 'invalid GitHub Actions OIDC token' },
          401,
        );
      const body = executionBootstrapSchema.safeParse(await context.req.json());
      if (!body.success)
        return context.json({ error: 'invalid bootstrap payload' }, 400);
      const bootstrap = await consumePrReviewBootstrap(
        configuration.prisma,
        {
          executionId: context.req.param('executionId'),
          capability: body.data.capability,
          runId: BigInt(claims.run_id),
          runAttempt: claims.run_attempt,
          repositoryId:
            configuration.githubReviewActions.oidcTrustPolicy.repositoryId,
        },
        configuration.now?.(),
      );
      return bootstrap
        ? context.json(bootstrap)
        : context.json({ error: 'review execution is unavailable' }, 404);
    },
  );

  app.post(
    '/github/actions/pr-reviews/:executionId/codex/session',
    async (context) => {
      if (!configuration.githubReviewActions || !codexProxy)
        return context.notFound();
      const claims = await verifyActionsRequest(
        context.req.header('authorization'),
        configuration.githubReviewActions,
      );
      if (!claims)
        return context.json(
          { error: 'invalid GitHub Actions OIDC token' },
          401,
        );
      const executionId = context.req.param('executionId');
      const runId = BigInt(claims.run_id);
      if (
        !(await getActivePrReviewRun(
          configuration.prisma,
          executionId,
          runId,
          claims.run_attempt,
        ))
      ) {
        return context.json({ error: 'review execution is unavailable' }, 404);
      }
      const now = configuration.now?.() ?? new Date();
      const expiresAt = new Date(
        now.getTime() +
          (codexProxy.sessionTtlMilliseconds ??
            defaultCodexSessionTtlMilliseconds),
      );
      const accessToken = await issuePrReviewProxyToken({
        executionId,
        runId,
        runAttempt: claims.run_attempt,
        expiresAt,
        secret: codexProxy.sessionTokenSecret,
        now,
      });
      return context.json({
        baseUrl: codexProxy.publicBaseUrl,
        accessToken,
        expiresAt: expiresAt.toISOString(),
      });
    },
  );

  app.post(
    '/github/actions/pr-reviews/:executionId/repository/session',
    async (context) => {
      if (
        !configuration.githubReviewActions ||
        !configuration.githubReviewReadTokenProvider
      ) {
        return context.notFound();
      }
      const claims = await verifyActionsRequest(
        context.req.header('authorization'),
        configuration.githubReviewActions,
      );
      if (!claims)
        return context.json(
          { error: 'invalid GitHub Actions OIDC token' },
          401,
        );
      const executionId = context.req.param('executionId');
      if (
        !(await getActivePrReviewRun(
          configuration.prisma,
          executionId,
          BigInt(claims.run_id),
          claims.run_attempt,
        ))
      ) {
        return context.json({ error: 'review execution is unavailable' }, 404);
      }
      const session = await configuration.githubReviewReadTokenProvider.issue(
        configuration.githubReviewActions.oidcTrustPolicy.repository,
      );
      return context.json({
        accessToken: session.token,
        expiresAt: session.expiresAt.toISOString(),
      });
    },
  );

  app.post(
    '/github/actions/pr-reviews/:executionId/callback',
    async (context) => {
      if (!configuration.githubReviewActions) return context.notFound();
      const claims = await verifyActionsRequest(
        context.req.header('authorization'),
        configuration.githubReviewActions,
      );
      if (!claims)
        return context.json(
          { error: 'invalid GitHub Actions OIDC token' },
          401,
        );
      const body = prReviewCallbackSchema.safeParse(await context.req.json());
      if (!body.success)
        return context.json({ error: 'invalid review result' }, 400);
      const identity = {
        executionId: context.req.param('executionId'),
        runId: BigInt(claims.run_id),
        runAttempt: claims.run_attempt,
      };
      const accepted =
        'workflowFailure' in body.data
          ? await failPrReviewRun(
              configuration.prisma,
              identity,
              configuration.now?.(),
            )
          : await acceptPrReviewCallback(
              configuration.prisma,
              { ...identity, result: body.data.result },
              configuration.now?.(),
            );
      return context.json(
        { status: accepted ? 'accepted' : 'rejected' },
        accepted ? 202 : 409,
      );
    },
  );

  app.post('/codex/proxy/v1/lark-office/tool', async (context) => {
    if (!officeService || !officeProxy) return context.notFound();
    const token = bearerToken(context.req.header('authorization'));
    if (!token) return context.json({ error: 'invalid proxy token' }, 401);
    const claims = await verifyExecutionProxyToken(
      token,
      officeProxy.sessionTokenSecret,
      configuration.now?.(),
    ).catch(() => null);
    const binding = claims && officeService.bindingFor(claims);
    if (!binding)
      return context.json({ error: 'execution is unavailable' }, 403);
    const body = larkOfficeCommandSchema.safeParse(
      await readBoundedJson(context.req.raw, 12 * 1024),
    );
    if (!body.success)
      return context.json({ error: 'invalid office command' }, 400);
    if (
      !(await verifyExecutionProxyToken(
        token,
        officeProxy.sessionTokenSecret,
        configuration.now?.(),
      ).catch(() => null))
    )
      return context.json({ error: 'invalid proxy token' }, 401);
    const result = await officeService
      .tool(binding, body.data.args)
      .catch(() => null);
    if (!result)
      return context.json({ error: 'office command unavailable' }, 409);
    context.header('Cache-Control', 'no-store');
    return context.json(result);
  });

  app.post('/codex/proxy/v1/responses', async (context) => {
    const signing = signingProxy;
    if (!signing) {
      return context.json({ error: 'Codex proxy is not configured' }, 404);
    }
    const token = bearerToken(context.req.header('authorization'));
    if (!token) return context.json({ error: 'invalid proxy token' }, 401);

    const now = configuration.now?.() ?? new Date();
    let authorized = false;
    let reviewSession = false;
    let proxy = codexProxy;
    let fetchUpstream = configuration.codexProxy?.fetch ?? fetch;
    let scopedInstruction: string | undefined;
    let questionExecution:
      | { id: string; run: ExecutionRunIdentity; attemptId?: string }
      | undefined;
    try {
      const claims = await verifyExecutionProxyToken(
        token,
        signing.sessionTokenSecret,
        now,
      );
      if (claims.office_run) {
        const binding = officeService?.bindingFor(claims);
        if (!officeService || !binding)
          return context.json({ error: 'execution is unavailable' }, 403);
        const body = await readBoundedJson(
          context.req.raw,
          maximumCodexRequestBytes,
        );
        if (!isJsonObject(body))
          return context.json({ error: 'invalid Codex request JSON' }, 400);
        if (
          !(await verifyExecutionProxyToken(
            token,
            signing.sessionTokenSecret,
            configuration.now?.(),
          ).catch(() => null))
        )
          return context.json({ error: 'invalid proxy token' }, 401);
        const response = await officeService
          .model(binding, body, context.req.raw.signal)
          .catch(() => null);
        if (!response)
          return context.json(
            { error: 'office model session unavailable' },
            403,
          );
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return context.json({ error: 'Codex upstream is unavailable' }, 502);
        }
        return new Response(response.body, {
          status: response.status,
          headers: {
            'cache-control': 'no-store',
            'content-type':
              response.headers.get('content-type') ?? 'application/json',
          },
        });
      }
      if (claims.feishu_run) {
        if (!feishu || !feishuProxy)
          return context.json({ error: 'execution is unavailable' }, 403);
        proxy = feishuProxy;
        fetchUpstream = feishu.proxy.fetch ?? fetch;
        questionExecution = {
          id: claims.execution_id,
          run: {
            externalRunId: BigInt(claims.feishu_run.runId),
            externalRunAttempt: claims.feishu_run.runAttempt,
            feishu: feishu.scope,
          },
        };
      } else if (claims.smoke_run) {
        if (!smoke || !smokeProxy)
          return context.json({ error: 'execution is unavailable' }, 403);
        proxy = smokeProxy;
        fetchUpstream = smoke.proxy.fetch ?? fetch;
        const run: ExecutionRunIdentity = {
          externalRunId: BigInt(claims.smoke_run.runId),
          externalRunAttempt: claims.smoke_run.runAttempt,
          smokeWorkspaceId: smoke.workspaceId,
        };
        const bootstrap = await executionService.getActiveExecutionBootstrap(
          configuration.prisma,
          claims.execution_id,
          now,
          undefined,
          run,
        );
        if (
          !bootstrap?.instruction ||
          !bootstrap.attemptId ||
          bootstrap.executionId !== claims.execution_id
        )
          return context.json({ error: 'execution is unavailable' }, 403);
        questionExecution = {
          id: bootstrap.executionId,
          attemptId: bootstrap.attemptId,
          run,
        };
      } else if (proxy) {
        authorized = Boolean(
          await executionService.getActiveExecutionBootstrap(
            configuration.prisma,
            claims.execution_id,
            now,
            configuration.larkOAuth?.cipher,
            undefined,
            configuration.githubActions?.oidcTrustPolicy.repositoryId,
            configuration.larkOAuth,
          ),
        );
      }
    } catch {
      if (!codexProxy)
        return context.json({ error: 'invalid proxy token' }, 401);
      try {
        const review = await verifyPrReviewProxyToken(
          token,
          codexProxy.sessionTokenSecret,
          now,
        );
        authorized = await getActivePrReviewRun(
          configuration.prisma,
          review.review_execution_id,
          BigInt(review.run_id),
          review.run_attempt,
        );
        reviewSession = authorized;
      } catch {
        return context.json({ error: 'invalid proxy token' }, 401);
      }
    }
    if ((!authorized && !questionExecution) || !proxy)
      return context.json({ error: 'execution is unavailable' }, 403);

    const contentLength = Number(context.req.header('content-length'));
    if (
      Number.isFinite(contentLength) &&
      contentLength > maximumCodexRequestBytes &&
      !reviewSession
    ) {
      return context.json({ error: 'Codex request is too large' }, 413);
    }

    let body: unknown;
    try {
      body = questionExecution
        ? await readBoundedJson(context.req.raw, maximumCodexRequestBytes)
        : await context.req.json();
    } catch {
      return context.json({ error: 'invalid Codex request JSON' }, 400);
    }
    if (!isJsonObject(body)) {
      return context.json({ error: 'invalid Codex request JSON' }, 400);
    }
    if (questionExecution) {
      const current = configuration.now?.() ?? new Date();
      try {
        await verifyExecutionProxyToken(
          token,
          signing.sessionTokenSecret,
          current,
        );
        const bootstrap = await executionService.getActiveExecutionBootstrap(
          configuration.prisma,
          questionExecution.id,
          current,
          undefined,
          questionExecution.run,
        );
        if (
          bootstrap?.executionId !== questionExecution.id ||
          (questionExecution.attemptId !== undefined &&
            bootstrap.attemptId !== questionExecution.attemptId)
        )
          return context.json({ error: 'execution is unavailable' }, 403);
        scopedInstruction = bootstrap.instruction;
      } catch {
        return context.json({ error: 'execution is unavailable' }, 403);
      }
      if (!scopedInstruction)
        return context.json({ error: 'execution is unavailable' }, 403);
    }

    try {
      const started = performance.now();
      const response = await fetchUpstream(proxy.upstreamResponsesUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: context.req.raw.signal,
        headers: {
          authorization: `Bearer ${proxy.upstreamApiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(
          scopedInstruction
            ? {
                model: proxy.model,
                input: scopedInstruction,
                stream: body.stream === true,
                store: false,
                tools: [],
              }
            : { ...body, model: proxy.model },
        ),
      });
      const contentType = response.headers.get('content-type');
      const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();
      if (
        smoke?.trace &&
        questionExecution?.run.smokeWorkspaceId &&
        /^[A-Za-z0-9_-]{1,128}$/.test(questionExecution.id)
      ) {
        try {
          smoke.trace({
            event: 'smoke_proxy_response',
            executionId: questionExecution.id,
            status: response.status,
            streamRequested: body.stream === true,
            isEventStream: mediaType === 'text/event-stream',
            durationMs: Math.round(performance.now() - started),
          });
        } catch {
          // Optional local diagnostics must not change the response stream.
        }
      }
      if (questionExecution && !response.ok) {
        // Discard provider details without buffering or waiting for a stream.
        void response.body?.cancel().catch(() => undefined);
        return questionProxyError(response.status, mediaType);
      }
      const headers = new Headers({ 'cache-control': 'no-store' });
      if (contentType) headers.set('content-type', contentType);
      return new Response(response.body, {
        status: response.status,
        headers,
      });
    } catch {
      if (questionExecution) return questionProxyError();
      return context.json({ error: 'Codex upstream is unavailable' }, 502);
    }
  });

  app.post(
    '/github/actions/executions/:executionId/callback',
    async (context) => {
      if (!configuration.githubActions && !smoke && !feishu && !office) {
        return context.json(
          { error: 'GitHub Actions execution is not configured' },
          404,
        );
      }
      const run = await workflowRun(context.req.header('authorization'));
      if (!run) {
        return context.json(
          { error: 'invalid GitHub Actions OIDC token' },
          401,
        );
      }

      const executionId = context.req.param('executionId');
      const now = configuration.now?.();
      if (run.feishu?.office && officeService) {
        const body = codexFeishuOfficeCallbackSchema.safeParse(
          await readBoundedJson(context.req.raw, 24 * 1024),
        );
        if (!body.success)
          return context.json({ error: 'invalid callback payload' }, 400);
        try {
          const settled = await officeService.callback(
            executionId,
            body.data,
            run,
            now,
          );
          return settled
            ? context.json(
                { status: 'accepted', executionStatus: settled.status },
                202,
              )
            : context.json({ status: 'rejected' }, 409);
        } catch {
          return context.json({ error: 'callback unavailable' }, 503);
        }
      }
      if (run.feishu) {
        const body = codexFeishuCallbackSchema.safeParse(
          await readBoundedJson(context.req.raw, 32 * 1024),
        );
        if (!body.success)
          return context.json({ error: 'invalid callback payload' }, 400);
        try {
          const accept =
            executionService.acceptCodexFeishuCallback ??
            acceptCodexFeishuCallback;
          const result = await accept(
            configuration.prisma,
            { executionId, ...body.data, now: configuration.now?.() },
            { ...run, feishu: run.feishu },
          );
          return context.json(
            { status: result.accepted ? 'accepted' : 'rejected' },
            result.accepted ? 202 : 409,
          );
        } catch {
          return context.json({ error: 'callback unavailable' }, 503);
        }
      }
      if (run.smokeWorkspaceId) {
        const body = codexSmokeCallbackSchema.safeParse(
          await readBoundedJson(context.req.raw, 32 * 1024),
        );
        if (!body.success)
          return context.json({ error: 'invalid callback payload' }, 400);
        try {
          const accept =
            executionService.acceptCodexSmokeCallback ??
            acceptCodexSmokeCallback;
          const result = await accept(
            configuration.prisma,
            {
              executionId,
              ...body.data,
              now: configuration.now?.(),
            },
            { ...run, smokeWorkspaceId: run.smokeWorkspaceId },
          );
          return context.json(
            { status: result.accepted ? 'accepted' : 'rejected' },
            result.accepted ? 202 : 409,
          );
        } catch {
          return context.json({ error: 'callback unavailable' }, 503);
        }
      }

      if (
        !(await executionService.bindExecutionToExternalRun(
          configuration.prisma,
          executionId,
          run.externalRunId,
          run.externalRunAttempt,
        ))
      )
        return context.json({ error: 'execution is unavailable' }, 404);

      const body = executionCallbackSchema.safeParse(
        await context.req.json().catch(() => undefined),
      );
      if (!body.success)
        return context.json({ error: 'invalid callback payload' }, 400);

      const result =
        await executionService.acceptExecutionCallbackByExecutionId(
          configuration.prisma,
          {
            executionId,
            ...body.data,
            now,
          },
          run,
        );
      return context.json(
        { status: result.accepted ? 'accepted' : 'rejected' },
        result.accepted ? 202 : 409,
      );
    },
  );

  return app;
}
