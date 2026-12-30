import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export const sessionToken = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function gatewayOrigin() {
  const gateway = new URL(process.env.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL);
  if (gateway.protocol !== 'https:' || gateway.href !== `${gateway.origin}/`)
    throw new Error();
  return gateway;
}

export function createGatewayPost(audience) {
  return async function post(
    gateway,
    executionId,
    endpoint,
    payload,
    stream = false,
    signal,
  ) {
    const deadline = (ms) =>
      signal
        ? AbortSignal.any([signal, AbortSignal.timeout(ms)])
        : AbortSignal.timeout(ms);
    const oidcUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
    oidcUrl.searchParams.set('audience', audience);
    const oidc = await fetch(oidcUrl, {
      redirect: 'error',
      signal: deadline(10_000),
      headers: {
        authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
      },
    });
    if (!oidc.ok) throw new Error();
    const { value } = await oidc.json();
    if (typeof value !== 'string' || !sessionToken.test(value))
      throw new Error();
    const response = await fetch(
      new URL(`/github/actions/executions/${executionId}/${endpoint}`, gateway),
      {
        method: 'POST',
        redirect: 'error',
        signal: deadline(stream ? 125_000 : 30_000),
        headers: {
          authorization: `Bearer ${value}`,
          'content-type': 'application/json',
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      },
    );
    if (
      response.status === 409 &&
      endpoint === 'native/claim' &&
      payload.action === 'delivery'
    ) {
      const body = await response.json();
      if (body?.status === 'card_pending') return { status: 'card_pending' };
    }
    if (!response.ok) throw new Error();
    return stream ? response : response.json();
  };
}

export async function readDispatch() {
  const executionId = process.env.EXECUTION_ID;
  const event = JSON.parse(
    await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'),
  );
  const capability = event.inputs?.bootstrap_capability;
  if (
    !/^[A-Za-z0-9_-]{1,128}$/.test(executionId ?? '') ||
    !/^[A-Za-z0-9_-]{43}$/.test(capability ?? '')
  )
    throw new Error();
  console.log(`::add-mask::${capability}`);

  return { executionId, capability };
}

export const textResult = (text, error = false) => ({
  content: [{ type: 'text', text }],
  ...(error ? { isError: true } : {}),
});

export async function serveOfficeMcp(tools, execute) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (Buffer.byteLength(line) > 64 * 1024) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      continue;
    }
    if (!request || request.jsonrpc !== '2.0' || request.id === undefined)
      continue;
    let result;
    try {
      if (request.method === 'initialize') {
        const supported = [
          '2024-11-05',
          '2025-03-26',
          '2025-06-18',
          '2025-11-25',
        ];
        const requested = request.params?.protocolVersion;
        result = {
          protocolVersion: supported.includes(requested)
            ? requested
            : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'deepauto-feishu-office', version: '1.0.0' },
        };
      } else if (request.method === 'ping') result = {};
      else if (request.method === 'tools/list') result = { tools };
      else if (request.method === 'tools/call') {
        const { name, arguments: args } = request.params;
        if (!tools.some((tool) => tool.name === name)) throw new Error();
        result = await execute(name, args);
      } else {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: 'Unsupported method' },
          })}\n`,
        );
        continue;
      }
    } catch {
      result = textResult('Office tool unavailable for this request.', true);
    }
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`,
    );
  }
}

export function codexConfig(model, proxyUrl, native = false) {
  return [
    'model_provider = "deepauto"',
    `model = ${JSON.stringify(model)}`,
    'approval_policy = "never"',
    'web_search = "disabled"',
    'project_doc_max_bytes = 0',
    '[features]',
    ...(native
      ? [
          'shell_tool = true',
          'unified_exec = true',
          'view_image = false',
          'search_tool = false',
          'goals = false',
        ]
      : ['shell_tool = false', 'unified_exec = false']),
    'apply_patch_freeform = false',
    'hooks = false',
    'codex_hooks = false',
    'plugins = false',
    'apps = false',
    'multi_agent = false',
    'request_permissions = false',
    'request_permissions_tool = false',
    '[model_providers.deepauto]',
    'name = "DeepAuto office execution proxy"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    `base_url = ${JSON.stringify(proxyUrl)}`,
    'env_key = "DEEPAUTO_CODEX_PROXY_TOKEN"',
    '[shell_environment_policy]',
    'inherit = "none"',
    'exclude = ["DEEPAUTO_CODEX_PROXY_TOKEN"]',
    ...(native ? [] : ['[mcp_servers.office]']),
  ];
}

export async function readCodexFinal(output) {
  const lines = createInterface({ input: output, crlfDelay: Infinity });
  let answerText;
  let completed = false;
  let bytes = 0;
  for await (const line of lines) {
    bytes += Buffer.byteLength(line);
    if (bytes > 2 * 1024 * 1024) return undefined;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === 'turn.completed') completed = true;
    if (
      event?.type !== 'item.completed' ||
      event.item?.type !== 'agent_message'
    )
      continue;
    const text =
      typeof event.item.text === 'string' ? event.item.text.trim() : '';
    answerText = text && text.length <= 3_500 ? text : undefined;
  }
  return completed ? answerText : undefined;
}

export async function runCodex(
  codex,
  work,
  env,
  prompt,
  expectsAnswer,
  timeout = 7 * 60_000,
) {
  const child = spawn(
    codex,
    [
      'exec',
      '--ephemeral',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '--json',
      '-',
    ],
    { cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, timeout);
  const exit = new Promise((resolveExit) => {
    child.once('error', () => resolveExit(null));
    child.once('close', resolveExit);
  });

  // 只在内存中解析 JSON 事件，禁止转发 Codex 输出到 Actions 日志。
  let answer;
  if (expectsAnswer) {
    answer = readCodexFinal(child.stdout)
      .catch(() => undefined)
      .finally(() => child.stdout.resume());
  } else {
    child.stdout.resume();
  }
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  try {
    const [code, answerText] = await Promise.all([exit, answer]);
    return { code, timedOut, answerText };
  } finally {
    clearTimeout(timer);
  }
}
