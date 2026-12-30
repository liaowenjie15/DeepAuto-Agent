import {
  type CodexFeishuGeneration,
  codexFeishuSessionSchema,
} from '@deepauto/contracts';
import {
  type ExecutionRunIdentity,
  prepareLarkCodexQuestion,
} from '@deepauto/db';
import {
  type ExecutionProxyTokenClaims,
  verifyExecutionProxyToken,
} from '@deepauto/github';
import type {
  configuredCodexProxy,
  GatewayConfiguration,
  GatewayExecutionService,
} from './app';
import { agentScope } from './execution-identity';
import { agentModelContext } from './feishu-agent';

export const maximumCodexRequestBytes = 1024 * 1024;

export async function prepareQuestionSession({
  configuration,
  service,
  run,
  executionId,
  attemptId,
  body,
}: {
  configuration: GatewayConfiguration;
  service: GatewayExecutionService;
  run: ExecutionRunIdentity;
  executionId: string;
  attemptId: string;
  body: unknown;
}): Promise<Response | CodexFeishuGeneration | undefined> {
  const parsed = codexFeishuSessionSchema.safeParse(body);
  if (
    !parsed.success ||
    ('attemptId' in parsed.data && parsed.data.attemptId !== attemptId)
  )
    return Response.json(
      { error: 'invalid question session' },
      { status: 400 },
    );
  const afterFirst = 'completedGeneration' in parsed.data;
  const prepare = service.prepareLarkCodexQuestion ?? prepareLarkCodexQuestion;
  try {
    const decision = await prepare(configuration.prisma, {
      executionId,
      attemptId,
      run,
      pilot: configuration.codexFeishu?.supplementPilot,
      action: afterFirst ? 'after-first' : 'session',
    });
    if (decision?.kind === 'legacy' && !afterFirst && !run.feishu?.agent)
      return undefined;
    if (
      decision?.kind === 'session' &&
      decision.generation === (afterFirst ? 2 : 1)
    )
      return decision.generation;
    if (decision?.kind === 'final' && afterFirst)
      return Response.json(
        { final: true },
        { headers: { 'cache-control': 'no-store' } },
      );
    return Response.json(
      { error: 'question session unavailable' },
      { status: 409 },
    );
  } catch {
    return Response.json(
      { error: 'question session unavailable' },
      { status: 503 },
    );
  }
}

function questionProxyError(status = 502, mediaType?: string) {
  // 304 不能附带 JSON，网络错误的状态码可能是 0。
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

type QuestionProxy = {
  request: Request;
  token: string;
  claims: ExecutionProxyTokenClaims;
  proxy: ReturnType<typeof configuredCodexProxy>;
  configuration: GatewayConfiguration;
  service: GatewayExecutionService;
  readBody: () => Promise<unknown>;
};

const unavailable = () =>
  Response.json({ error: 'execution is unavailable' }, { status: 403 });

// 只信任服务端绑定和落库问题。工作流不能指定模型输入、历史或工具。
export async function proxyCodexQuestion({
  request,
  token,
  claims,
  proxy,
  configuration,
  service,
  readBody,
}: QuestionProxy): Promise<Response> {
  const feishu = configuration.codexFeishu;
  const smoke = configuration.codexSmoke;
  const executionId = claims.execution_id;
  const bound = claims.feishu_run ?? claims.smoke_run;
  if (!bound || (claims.feishu_run ? !feishu : !smoke)) return unavailable();
  const scoped =
    claims.feishu_run && 'generation' in claims.feishu_run
      ? claims.feishu_run
      : undefined;
  const run: ExecutionRunIdentity = {
    externalRunId: BigInt(bound.runId),
    externalRunAttempt: bound.runAttempt,
    ...(claims.feishu_run
      ? {
          feishu:
            scoped?.agent && feishu ? agentScope(feishu.scope) : feishu?.scope,
        }
      : { smokeWorkspaceId: smoke?.workspaceId }),
  };
  const clock = () => configuration.now?.() ?? new Date();
  const load = (at: Date) =>
    service.getActiveExecutionBootstrap(
      configuration.prisma,
      executionId,
      at,
      undefined,
      run,
    );
  const generation = scoped?.generation;
  let attemptId = scoped?.attemptId;
  let upstreamBody: string;
  let stream: boolean;
  try {
    if (claims.smoke_run) {
      const initial = await load(clock());
      if (
        !initial?.instruction ||
        !initial.attemptId ||
        initial.executionId !== executionId
      )
        return unavailable();
      attemptId = initial.attemptId;
    }
    const body = await readBody();
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return Response.json(
        { error: 'invalid Codex request JSON' },
        { status: 400 },
      );
    stream = 'stream' in body && body.stream === true;
    const current = clock();
    await verifyExecutionProxyToken(token, proxy.sessionTokenSecret, current);
    const bootstrap = await load(current);
    if (
      !bootstrap?.instruction ||
      bootstrap.executionId !== executionId ||
      (attemptId !== undefined && bootstrap.attemptId !== attemptId)
    )
      return unavailable();
    const agent = scoped?.agent ? agentModelContext(body) : undefined;
    if (agent === null) return unavailable();
    const serialize = (supplements: string[]) =>
      JSON.stringify({
        model: proxy.model,
        ...(claims.feishu_run &&
          bootstrap.codexEffort && {
            reasoning: { effort: bootstrap.codexEffort },
          }),
        input:
          supplements.length || agent
            ? [
                ...[bootstrap.instruction, ...supplements].map((text) => ({
                  role: 'user',
                  content: [{ type: 'input_text', text }],
                })),
                ...(agent?.input ?? []),
              ]
            : bootstrap.instruction,
        stream,
        store: false,
        ...(agent ? agent.settings : { tools: [] }),
      });
    let supplements: string[] = [];
    if (claims.feishu_run) {
      const prepare =
        service.prepareLarkCodexQuestion ?? prepareLarkCodexQuestion;
      const result = await prepare(configuration.prisma, {
        executionId,
        run,
        attemptId: bootstrap.attemptId,
        pilot: feishu?.supplementPilot,
        ...(agent?.digests.length && generation
          ? { action: 'continue' as const, generation, digests: agent.digests }
          : { action: 'generate' as const, generation }),
        fitsInput: (texts) =>
          Buffer.byteLength(serialize(texts)) <= maximumCodexRequestBytes,
      });
      if (result?.kind === 'generate' && generation !== undefined)
        supplements = result.supplements;
      else if (result?.kind !== 'legacy' || generation !== undefined)
        return unavailable();
    }
    upstreamBody = serialize(supplements);
  } catch {
    return unavailable();
  }

  const fetchUpstream =
    (claims.feishu_run ? feishu : smoke)?.proxy.fetch ?? fetch;
  try {
    const started = performance.now();
    const response = await fetchUpstream(proxy.upstreamResponsesUrl, {
      method: 'POST',
      redirect: 'manual',
      signal: request.signal,
      headers: {
        authorization: `Bearer ${proxy.upstreamApiKey}`,
        'content-type': 'application/json',
      },
      body: upstreamBody,
    });
    const contentType = response.headers.get('content-type');
    const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();
    if (
      smoke?.trace &&
      claims.smoke_run &&
      /^[A-Za-z0-9_-]{1,128}$/.test(executionId)
    ) {
      try {
        smoke.trace({
          event: 'smoke_proxy_response',
          executionId,
          status: response.status,
          streamRequested: stream,
          isEventStream: mediaType === 'text/event-stream',
          durationMs: Math.round(performance.now() - started),
        });
      } catch {
        // 诊断记录不改变响应流。
      }
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return questionProxyError(response.status, mediaType);
    }
    const headers = new Headers({ 'cache-control': 'no-store' });
    if (contentType) headers.set('content-type', contentType);
    return new Response(response.body, { status: response.status, headers });
  } catch {
    return questionProxyError();
  }
}
