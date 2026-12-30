import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codexConfig,
  createGatewayPost,
  gatewayOrigin,
  readDispatch,
  runCodex,
  serveOfficeMcp,
  sessionToken,
  textResult,
} from './feishu-codex-runtime.mjs';

const audience = 'deepauto-codex-feishu-agent-v1';
const post = createGatewayPost(audience);
const launchFile = fileURLToPath(import.meta.url);

function checkTools(tools) {
  if (
    !Array.isArray(tools) ||
    tools.length !== 2 ||
    tools[0]?.name !== 'read_skill' ||
    tools[1]?.name !== 'cli_help'
  )
    throw new Error();
  return tools;
}

async function mcp() {
  const gateway = gatewayOrigin();
  const token = process.env.DEEPAUTO_CODEX_PROXY_TOKEN;
  if (!sessionToken.test(token ?? '')) throw new Error();
  const tools = checkTools(JSON.parse(process.env.DEEPAUTO_REFERENCE_TOOLS));
  await serveOfficeMcp(tools, async (name, args) => {
    const response = await fetch(
      new URL('/codex/proxy/v1/feishu-agent/tool', gateway),
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name, arguments: args }),
      },
    );
    if (!response.ok) throw new Error();
    const { text } = await response.json();
    if (
      typeof text !== 'string' ||
      !text ||
      Buffer.byteLength(text) > 64 * 1024
    )
      throw new Error();
    return textResult(text);
  });
}

async function installCodex(state, env) {
  const install = join(state, 'install');
  await mkdir(install, { mode: 0o700 });
  await writeFile(join(install, 'package.json'), '{"private":true}', {
    mode: 0o600,
  });
  const result = spawnSync(
    process.execPath,
    [
      '--no-env-file',
      'add',
      '--ignore-scripts',
      '--no-save',
      '@openai/codex@0.163.0',
    ],
    {
      cwd: install,
      env,
      stdio: 'ignore',
      timeout: 60_000,
      killSignal: 'SIGKILL',
    },
  );
  if (result.status !== 0) throw new Error();
  return join(install, 'node_modules', '.bin', 'codex');
}

async function main() {
  let state;
  let phase = 'configuration';
  try {
    const gateway = gatewayOrigin();
    const { executionId, capability } = await readDispatch();
    phase = 'bootstrap';
    const bootstrap = await post(gateway, executionId, 'bootstrap', {
      capability,
      supplementVersion: 1,
    });
    if (
      bootstrap.executionId !== executionId ||
      bootstrap.supplementVersion !== 1 ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(bootstrap.attemptId ?? '')
    )
      throw new Error();
    const { attemptId } = bootstrap;
    let generation = 1;
    let result;
    try {
      phase = 'INSTALL_CLI';
      state = await mkdtemp(
        join(process.env.RUNNER_TEMP, 'deepauto-feishu-agent-'),
      );
      const home = join(state, 'home');
      await mkdir(home, { mode: 0o700 });
      const env = { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' };
      const codex = await installCodex(state, env);
      phase = 'MODEL_SESSION';
      const first = await post(gateway, executionId, 'codex/session');
      const proxyUrl = new URL('/codex/proxy/v1', gateway).href;
      const deadline = performance.now() + 7 * 60_000;
      async function generate(session) {
        if (
          session.baseUrl !== proxyUrl ||
          session.generation !== generation ||
          typeof session.model !== 'string' ||
          !session.model ||
          session.model !== first.model ||
          !sessionToken.test(session.accessToken ?? '')
        )
          throw new Error();
        const tools = checkTools(session.tools);
        // 第二轮不能继承首轮 CLI 或 MCP 进程的上下文。输入和获准的补充由 Gateway 重建。
        const work = join(state, `work-${generation}`);
        const codexHome = join(state, `codex-home-${generation}`);
        await Promise.all(
          [work, codexHome].map((path) => mkdir(path, { mode: 0o700 })),
        );
        await writeFile(
          join(codexHome, 'config.toml'),
          [
            ...codexConfig(session.model, proxyUrl),
            `command = ${JSON.stringify(process.execPath)}`,
            `args = ${JSON.stringify(['--no-env-file', launchFile, '--mcp'])}`,
            'required = true',
            'enabled_tools = ["read_skill", "cli_help"]',
            'default_tools_approval_mode = "approve"',
            'tool_timeout_sec = 20',
            'env_vars = ["DEEPAUTO_CODEX_PROXY_TOKEN", "DEEPAUTO_CODEX_FEISHU_GATEWAY_URL", "DEEPAUTO_REFERENCE_TOOLS"]',
            '[mcp_servers.office.tools.read_skill]',
            'output_token_limit = 65536',
            '[mcp_servers.office.tools.cli_help]',
            'output_token_limit = 65536',
            '',
          ].join('\n'),
          { mode: 0o600 },
        );
        phase = 'EXECUTE_CLI';
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return { status: 'TIMED_OUT' };
        const exit = await runCodex(
          codex,
          work,
          {
            ...env,
            CODEX_HOME: codexHome,
            DEEPAUTO_CODEX_PROXY_TOKEN: session.accessToken,
            DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: gateway.href,
            DEEPAUTO_REFERENCE_TOOLS: JSON.stringify(tools),
          },
          'Answer the authorized project question using references when useful.',
          true,
          remaining,
        );
        if (exit.timedOut) return { status: 'TIMED_OUT' };
        if (exit.code !== 0) throw new Error();
        phase = 'VALIDATE_ANSWER';
        if (!exit.answerText) throw new Error();
        return { status: 'COMPLETED', answerText: exit.answerText };
      }
      result = await generate(first);
      if (result.status === 'COMPLETED') {
        phase = 'MODEL_SESSION';
        const next = await post(gateway, executionId, 'codex/session', {
          attemptId,
          completedGeneration: 1,
        });
        if (next.final !== true) {
          generation = 2;
          result = await generate(next);
        }
      }
    } catch {
      result = { status: 'FAILED', failureStage: phase };
    }
    phase = 'callback';
    const callback = await post(gateway, executionId, 'callback', {
      version: 'codex-feishu-agent-result.v1',
      attemptId,
      generation,
      result,
    });
    if (callback.status !== 'accepted' || result.status !== 'COMPLETED')
      process.exitCode = 1;
  } catch {
    console.error(`Feishu Agent failed during ${phase}`);
    process.exitCode = 1;
  } finally {
    if (state) await rm(state, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--mcp') {
  await mcp().catch(() => {
    process.exitCode = 1;
  });
} else {
  await main();
}
