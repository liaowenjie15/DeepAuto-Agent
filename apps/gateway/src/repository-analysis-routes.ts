import {
  type ExecutionProgressRequest,
  executionProgressRequestSchema,
  expectedRunTitle,
  repositoryAnalysisSupplementVersion,
} from '@deepauto/contracts';
import {
  type AnalysisSupplementScope,
  acceptExecutionProgress,
  acceptRepositoryAnalysisCallback,
  consumeExecutionBootstrapCapability,
  containsUnsafeAnalysisContent,
  getActiveRepositoryAnalysis,
  getRepositoryAnalysisBootstrap,
  type LarkTokenCipher,
  type PrismaClient,
  prepareLarkAnalysisSupplements,
  registerRepositoryAnalysisView,
  reserveRepositoryAnalysisModelCall,
  settleRepositoryAnalysisModelCall,
  startRepositoryAnalysisRead,
} from '@deepauto/db';
import {
  type GitHubActionsOidcTokenVerifier,
  type GitHubActionsOidcTrustPolicy,
  type GitHubWorkflowController,
  issueRepositoryAnalysisProxyToken,
  verifyGitHubActionsOidcToken,
  verifyRepositoryAnalysisProxyToken,
} from '@deepauto/github';
import type { Hono } from 'hono';
import { z } from 'zod';
import { matchesWorkflowTrustPolicy } from './execution-identity';

export type AnalysisGatewayConfiguration = {
  enabled: boolean;
  supplements?: AnalysisSupplementScope;
  prisma: PrismaClient;
  cipher: LarkTokenCipher;
  oidcTrustPolicy: GitHubActionsOidcTrustPolicy;
  verifyOidcToken?: GitHubActionsOidcTokenVerifier;
  controller: GitHubWorkflowController;
  issueReadToken(): Promise<{ token: string; expiresAt: Date }>;
  fetch?: typeof fetch;
  proxy: {
    upstreamResponsesUrl: string;
    upstreamApiKey: string;
    model: string;
    sessionTokenSecret: string;
  };
};
const bearer = (value?: string) =>
  /^Bearer\s+(.+)$/i.exec(value ?? '')?.[1] ?? '';
const bodyLimit = 1024 * 1024;
async function boundedJson(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > bodyLimit) throw new Error('Analysis request exceeds budget');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
export function mountRepositoryAnalysisRoutes(
  app: Hono,
  config: AnalysisGatewayConfiguration,
) {
  const policy = config.oidcTrustPolicy;
  const repository = {
    repository: policy.repository,
    repositoryId: policy.repositoryId,
  };
  if (!matchesWorkflowTrustPolicy('repository.analyze.v1', policy))
    throw new Error('Analysis OIDC policy invalid');
  async function identity(
    request: Request,
    executionId: string,
    bootstrap = false,
  ) {
    try {
      const claims = await verifyGitHubActionsOidcToken(
        bearer(request.headers.get('authorization') ?? undefined),
        policy,
        config.verifyOidcToken,
      );
      const runId = Number(claims.run_id);
      if (
        !/^[1-9]\d*$/.test(String(claims.run_id)) ||
        !Number.isSafeInteger(runId)
      )
        return null;
      const run = await config.controller.getRun({
        repository: policy.repository,
        runId,
      });
      if (
        run.id !== runId ||
        run.runAttempt !== claims.run_attempt ||
        run.displayTitle !==
          expectedRunTitle('repository.analyze.v1', executionId) ||
        !['queued', 'in_progress'].includes(run.status)
      )
        return null;
      const bound = {
        executionId,
        runId: BigInt(claims.run_id),
        runAttempt: claims.run_attempt,
      };
      if (
        !bootstrap &&
        !(await getActiveRepositoryAnalysis(
          config.prisma,
          bound,
          policy.repositoryId,
        ))
      )
        return null;
      return bound;
    } catch {
      return null;
    }
  }
  app.post('/github/actions/analyses/:executionId/bootstrap', async (c) => {
    if (!config.enabled) return c.notFound();
    const id = await identity(c.req.raw, c.req.param('executionId'), true);
    if (!id) return c.json({ error: 'Analysis unavailable' }, 403);
    let body: { capability: string; supplementVersion?: number };
    try {
      body = z
        .strictObject({
          capability: z.string().min(43).max(128),
          supplementVersion: z
            .literal(repositoryAnalysisSupplementVersion)
            .optional(),
        })
        .parse(await boundedJson(c.req.raw));
    } catch {
      return c.json({ error: 'Invalid request' }, 400);
    }
    const execution = await config.prisma.execution.findFirst({
      where: {
        id: id.executionId,
        capabilityId: 'repository.analyze.v1',
        attempt: {
          job: { repositoryAnalysis: { repositoryId: policy.repositoryId } },
        },
      },
      select: { id: true },
    });
    if (
      !execution ||
      !(await consumeExecutionBootstrapCapability(
        config.prisma,
        id.executionId,
        body.capability,
        id.runId,
        id.runAttempt,
        new Date(),
        {
          analysisRepositoryId: policy.repositoryId,
          analysisSupplements:
            !!config.supplements &&
            body.supplementVersion === repositoryAnalysisSupplementVersion,
        },
      ))
    )
      return c.json({ error: 'Analysis unavailable' }, 403);
    const data = await getRepositoryAnalysisBootstrap(
      config.prisma,
      id,
      policy.repositoryId,
      config.cipher,
    );
    return data ? c.json(data) : c.json({ error: 'Analysis unavailable' }, 403);
  });
  app.post(
    '/github/actions/analyses/:executionId/repository/session',
    async (c) => {
      if (!config.enabled) return c.notFound();
      if (!(await identity(c.req.raw, c.req.param('executionId'))))
        return c.json({ error: 'Analysis unavailable' }, 403);
      const session = await config.issueReadToken();
      return c.json({
        accessToken: session.token,
        expiresAt: session.expiresAt.toISOString(),
      });
    },
  );
  app.post('/github/actions/analyses/:executionId/supplements', async (c) => {
    if (!config.enabled || !config.supplements) return c.notFound();
    const id = await identity(c.req.raw, c.req.param('executionId'));
    if (!id) return c.json({ error: 'Analysis unavailable' }, 403);
    let request: { action: 'selection' | 'after-first' };
    try {
      request = z
        .strictObject({ action: z.enum(['selection', 'after-first']) })
        .parse(await boundedJson(c.req.raw));
    } catch {
      return c.json({ error: 'Invalid request' }, 400);
    }
    const decision = await prepareLarkAnalysisSupplements(
      config.prisma,
      id,
      repository,
      config.supplements,
      request.action === 'selection'
        ? { action: 'selection' }
        : { action: 'after-first' },
    );
    if (!decision || decision.kind === 'generate' || decision.kind === 'budget')
      return c.json({ error: 'Analysis unavailable' }, 409);
    return c.json(decision);
  });
  app.post('/github/actions/analyses/:executionId/codex/session', async (c) => {
    if (!config.enabled) return c.notFound();
    const id = await identity(c.req.raw, c.req.param('executionId'));
    if (!id) return c.json({ error: 'Analysis unavailable' }, 403);
    const current = await getActiveRepositoryAnalysis(
      config.prisma,
      id,
      policy.repositoryId,
    );
    if (!current) return c.json({ error: 'Analysis unavailable' }, 403);
    const phase = current.row.supplementPhase;
    const generation =
      phase === 'OPEN' ? 1 : phase === 'SECOND_READY' ? 2 : undefined;
    if (
      phase !== null &&
      (!config.supplements || !generation || !current.row.viewEncrypted)
    )
      return c.json({ error: 'Analysis unavailable' }, 409);
    const expiresAt = new Date(
      Math.min(
        Date.now() + 30 * 60_000,
        current.execution.callbackClaim?.expiresAt.getTime() ?? Date.now(),
        (current.row.startedAt ?? current.execution.startedAt).getTime() +
          current.budget.timeoutSeconds * 1000,
      ),
    );
    const accessToken = await issueRepositoryAnalysisProxyToken({
      ...id,
      generation,
      secret: config.proxy.sessionTokenSecret,
      expiresAt,
    });
    return c.json({
      accessToken,
      generation,
      model: config.proxy.model,
      expiresAt: expiresAt.toISOString(),
    });
  });
  app.post('/github/actions/analyses/:executionId/callback', async (c) => {
    // Closing the feature blocks new work but does not discard a bound report.
    const id = await identity(c.req.raw, c.req.param('executionId'), true);
    if (!id) return c.json({ error: 'Analysis unavailable' }, 403);
    let body: unknown;
    try {
      body = await boundedJson(c.req.raw);
    } catch {
      return c.json({ error: 'Invalid request' }, 400);
    }
    const accepted = await acceptRepositoryAnalysisCallback(
      config.prisma,
      id,
      policy.repositoryId,
      config.cipher,
      body,
    );
    return c.json(
      { status: accepted ? 'accepted' : 'rejected' },
      accepted ? 202 : 409,
    );
  });
  app.post('/github/actions/analyses/:executionId/start', async (c) => {
    if (!config.enabled) return c.notFound();
    const id = await identity(c.req.raw, c.req.param('executionId'));
    if (!id) return c.json({ error: 'Analysis unavailable' }, 403);
    const started = await startRepositoryAnalysisRead(
      config.prisma,
      id,
      policy.repositoryId,
    );
    return started
      ? c.json(started)
      : c.json({ error: 'Analysis unavailable' }, 403);
  });
  app.post('/github/actions/analyses/:executionId/view', async (c) => {
    if (!config.enabled) return c.notFound();
    const id = await identity(c.req.raw, c.req.param('executionId'), true);
    if (!id) return c.json({ error: 'Analysis unavailable' }, 403);
    let view: Parameters<typeof registerRepositoryAnalysisView>[4];
    try {
      view = z
        .strictObject({
          files: z
            .array(
              z.strictObject({
                path: z.string().min(1).max(512),
                lines: z.number().int().min(1).max(65537),
              }),
            )
            .max(200),
          sourceBytes: z.number().int().nonnegative(),
          toolCalls: z.number().int().nonnegative(),
          softLimitReached: z.boolean(),
          visitedPathHashes: z
            .array(z.string().regex(/^[a-f0-9]{64}$/))
            .max(200),
        })
        .parse(await boundedJson(c.req.raw));
    } catch {
      return c.json({ error: 'Invalid view' }, 400);
    }
    const accepted = await registerRepositoryAnalysisView(
      config.prisma,
      id,
      policy.repositoryId,
      config.cipher,
      view,
    );
    return c.json(
      { status: accepted ? 'accepted' : 'rejected' },
      accepted ? 202 : 409,
    );
  });
  app.post('/github/actions/analyses/:executionId/progress', async (c) => {
    const id = await identity(c.req.raw, c.req.param('executionId'));
    if (!id) return c.json({ error: 'Analysis unavailable' }, 403);
    let request: ExecutionProgressRequest;
    try {
      request = executionProgressRequestSchema.parse(
        await boundedJson(c.req.raw),
      );
    } catch {
      return c.json({ error: 'Invalid progress' }, 400);
    }
    const result = await acceptExecutionProgress(config.prisma, {
      executionId: id.executionId,
      externalRunId: id.runId,
      externalRunAttempt: id.runAttempt,
      repositoryId: policy.repositoryId,
      request,
      analysis: true,
    });
    return c.json({ status: result }, result === 'rejected' ? 409 : 202);
  });
  app.post('/codex/analysis-proxy/v1/responses', async (c) => {
    if (!config.enabled) return c.notFound();
    let claims: Awaited<ReturnType<typeof verifyRepositoryAnalysisProxyToken>>;
    try {
      claims = await verifyRepositoryAnalysisProxyToken(
        bearer(c.req.header('authorization')),
        config.proxy.sessionTokenSecret,
      );
    } catch {
      return c.json({ error: 'Invalid analysis token' }, 401);
    }
    const id = {
      executionId: claims.analysis_execution_id,
      runId: BigInt(claims.run_id),
      runAttempt: claims.run_attempt,
    };
    let body: z.infer<typeof analysisModelRequestSchema>;
    try {
      body = analysisModelRequestSchema.parse(await boundedJson(c.req.raw));
    } catch {
      return c.json({ error: 'Invalid analysis model request' }, 400);
    }
    // Explicitly allow only the initial text turn. Provider IDs, files, images,
    // URLs as resources, tool outputs and encrypted history cannot enter here.
    if (
      containsUnsafeAnalysisContent(
        JSON.stringify({ input: body.input, instructions: body.instructions }),
      )
    )
      return c.json({ error: 'Unsafe analysis input' }, 400);
    const maxOutput = body.max_output_tokens ?? 2_000;
    const inputFor = (supplements: string[]) => {
      if (!supplements.length) return body.input;
      const original =
        typeof body.input === 'string'
          ? [{ role: 'user', content: body.input }]
          : body.input;
      return [
        ...original,
        {
          role: 'user',
          content: JSON.stringify({ supplementalRequirements: supplements }),
        },
      ];
    };
    const measureInput = (texts: string[]) =>
      Buffer.byteLength(
        JSON.stringify({
          input: inputFor(texts),
          instructions: body.instructions,
        }),
        'utf8',
      ) + 4096;
    let input: ReturnType<typeof inputFor> = body.input;
    let inputTokens = measureInput([]);
    let reservationId: string;
    if (claims.generation !== undefined) {
      if (!config.supplements)
        return c.json({ error: 'Analysis unavailable' }, 403);
      const decision = await prepareLarkAnalysisSupplements(
        config.prisma,
        id,
        repository,
        config.supplements,
        {
          action: 'generate',
          generation: claims.generation,
          outputTokens: maxOutput,
          measureInput,
        },
      );
      if (decision?.kind === 'budget') {
        c.header('x-deepauto-analysis-decision', 'model-budget');
        return c.json({ error: 'Analysis model budget exhausted' }, 429);
      }
      if (decision?.kind === 'final') {
        c.header('x-deepauto-analysis-decision', 'no-additions');
        return c.json({ error: 'No eligible additions' }, 409);
      }
      if (decision?.kind !== 'generate')
        return c.json({ error: 'Analysis unavailable' }, 409);
      input = inputFor(decision.supplements);
      inputTokens = measureInput(decision.supplements);
      reservationId = decision.reservationId;
    } else {
      const reservation = await reserveRepositoryAnalysisModelCall(
        config.prisma,
        id,
        policy.repositoryId,
        inputTokens,
        maxOutput,
      );
      if (!reservation)
        return c.json(
          { error: 'Analysis budget exhausted or execution unavailable' },
          429,
        );
      reservationId = reservation.id;
    }
    try {
      const response = await (config.fetch ?? fetch)(
        config.proxy.upstreamResponsesUrl,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${config.proxy.upstreamApiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: config.proxy.model,
            input,
            instructions: body.instructions,
            stream: body.stream ?? false,
            max_output_tokens: maxOutput,
            store: false,
            tools: [],
          }),
          signal: AbortSignal.timeout(120_000),
        },
      );
      // Buffer a bounded response to settle only provider-confirmed usage. Failed
      // or ambiguous calls keep the full reservation and are never retried.
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader)
        try {
          for (;;) {
            const item = await reader.read();
            if (item.done) break;
            size += item.value.length;
            if (size > 2_000_000)
              throw new Error('Analysis response exceeds budget');
            chunks.push(item.value);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      const payload = Buffer.concat(chunks).toString('utf8');
      let inputCharged = inputTokens;
      let outputCharged = maxOutput;
      if (response.ok) {
        let usage: unknown;
        if (body.stream) {
          for (const line of payload.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              const event = JSON.parse(line.slice(6));
              if (event.type === 'response.completed')
                usage = event.response?.usage;
            } catch {
              /* non-JSON SSE delimiter */
            }
          }
        } else {
          try {
            usage = JSON.parse(payload).usage;
          } catch {
            /* retain reservation */
          }
        }
        const actual = z
          .object({
            input_tokens: z.number().int().nonnegative(),
            output_tokens: z.number().int().nonnegative(),
          })
          .safeParse(usage);
        if (
          actual.success &&
          (await settleRepositoryAnalysisModelCall(
            config.prisma,
            reservationId,
            {
              inputTokens: actual.data.input_tokens,
              outputTokens: actual.data.output_tokens,
            },
          ))
        ) {
          inputCharged = actual.data.input_tokens;
          outputCharged = actual.data.output_tokens;
        }
      }
      if (!response.ok)
        return c.json({ error: 'Analysis model unavailable' }, 502);
      return new Response(payload, {
        status: response.status,
        headers: {
          'content-type':
            response.headers.get('content-type') ?? 'application/json',
          'x-deepauto-input-reserved': String(inputCharged),
          'x-deepauto-output-reserved': String(outputCharged),
        },
      });
    } catch {
      return c.json({ error: 'Analysis model unavailable' }, 502);
    }
  });
}

const textPart = z.strictObject({
  type: z.literal('input_text'),
  text: z.string().max(300_000),
});
const textMessage = z
  .object({
    type: z.literal('message').optional(),
    role: z.enum(['system', 'developer', 'user']),
    content: z.union([z.string().max(300_000), z.array(textPart).max(10)]),
  })
  .strict();
export const analysisModelRequestSchema = z
  .object({
    input: z.union([
      z.string().max(300_000),
      z.array(textMessage).min(1).max(10),
    ]),
    instructions: z.string().max(16_000).optional(),
    tools: z.array(z.unknown()).max(0).optional(),
    max_output_tokens: z.number().int().positive().max(4_000).optional(),
    stream: z.boolean().optional(),
    model: z.string().max(200).optional(),
    store: z.literal(false).optional(),
    // Codex requests encrypted reasoning for its own response; it is deliberately
    // dropped and cannot be supplied as a later input or provider history ID.
    include: z
      .array(z.literal('reasoning.encrypted_content'))
      .max(1)
      .optional(),
    tool_choice: z.union([z.literal('auto'), z.literal('none')]).optional(),
    parallel_tool_calls: z.boolean().optional(),
    reasoning: z.unknown().optional(),
    text: z.unknown().optional(),
    metadata: z.unknown().optional(),
    prompt_cache_key: z.string().optional(),
  })
  .strict();
