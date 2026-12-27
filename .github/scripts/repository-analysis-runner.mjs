import { uploadTaskReport } from './task-artifact-upload.mjs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, mkdir, chmod, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { containsUnsafeAnalysisContent as sensitive } from './repository-analysis-safety.mjs';

const gateway = process.env.DEEPAUTO_GATEWAY_URL?.replace(/\/$/, '');
const executionId = process.env.DEEPAUTO_ANALYSIS_EXECUTION_ID;
const repository = process.env.GITHUB_REPOSITORY;
if (!gateway?.startsWith('https://') || !/^[A-Za-z0-9_-]+$/.test(executionId ?? '') || !repository) process.exit(1);
const root = await mkdtemp(join(tmpdir(), 'deepauto-analysis-'));
let server; let container; let deadline;
let attempted = [];
const usage = { inputTokens: 0, outputTokens: 0, files: 0, sourceBytes: 0, toolCalls: 0 };
async function run(command, args, { cwd = process.cwd(), env = process.env, input, limit = 2_000_000, timeout = 60_000, enforceDeadline = true } = {}) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const chunks = []; let size = 0;
  const duration = enforceDeadline && Number.isFinite(deadline) ? Math.min(timeout, Math.max(1, deadline - Date.now())) : timeout;
  const timer = setTimeout(() => child.kill('SIGKILL'), duration);
  child.stdout.on('data', chunk => { size += chunk.length; if (size > limit) child.kill('SIGKILL'); else chunks.push(chunk); });
  child.stdin.on('error', () => child.kill('SIGKILL'));
  child.stdin.end(input);
  const code = await new Promise(done => { child.once('close', done); child.once('error', () => done(1)); });
  clearTimeout(timer);
  if (code !== 0 || size > limit) throw new Error('Analysis controlled operation failed');
  return Buffer.concat(chunks);
}
async function oidc() {
  const response = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=deepauto-actions`, {
    headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Analysis identity unavailable');
  const { value } = await response.json(); if (typeof value !== 'string') throw new Error('Analysis identity unavailable'); return value;
}
async function post(path, body) {
  const response = await fetch(`${gateway}/github/actions/analyses/${executionId}/${path}`, {
    method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${await oidc()}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error('Analysis control plane unavailable'); return response.json();
}
function safePath(path) {
  return /^[A-Za-z0-9_./ -]+$/.test(path) && !path.startsWith('/') &&
    !path.split('/').some(part => !part || part === '.' || part === '..' || /^(?:\.git|\.env.*|node_modules|dist|coverage|logs?|data|secrets?|credentials?)$/i.test(part)) &&
    /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|vue|svelte|sql|md|json|ya?ml|toml|css|scss|less|html|xml|c|h|cpp|hpp|sh|bash|proto)$/i.test(path) && !sensitive(path);
}
function parseTree(bytes) {
  const entries = bytes.toString('utf8').split('\0').filter(Boolean);
  if (entries.length > 30_000) throw new Error('Analysis inventory exceeds budget');
  return entries.flatMap(entry => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
    return match && safePath(match[3]) ? [{ sha: match[2], path: match[3] }] : [];
  });
}
let request; let checkpoint; let budgetExhausted = false;
let generation; let callbackStarted = false; let secondStarted = false;
let inventory = new Map(); let reasons = [];
const progress = (attemptId, phase, sequence) => post('progress', { schemaVersion: 1, attemptId, phase, sequence }).catch(() => undefined);
try {
  const bootstrap = JSON.parse(await readFile(join(process.env.RUNNER_TEMP, 'deepauto-analysis-bootstrap.json'), 'utf8'));
  request = bootstrap.request; checkpoint = bootstrap.checkpoint;
  const supportsSupplements = bootstrap.supplementVersion === 1;
  await progress(bootstrap.attemptId, 'EXECUTING', 1);
  if (request.repository !== repository || !/^[a-f0-9]{40}$/.test(request.commit) || request.ref !== 'main') throw new Error('Analysis target mismatch');
  const budget = request.budget;
  const { deadline: fixedDeadline } = await post('start', {});
  deadline = Math.min(Date.now() + budget.timeoutSeconds * 1000, Date.parse(fixedDeadline));
  if (!Number.isFinite(deadline) || deadline <= Date.now()) throw new Error('Analysis deadline invalid');
  const objects = join(root, 'objects'); await mkdir(objects);
  const gitEnv = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' };
  await run('git', ['init', '--bare', objects], { env: gitEnv });
  const session = await post('repository/session', {});
  const askpass = join(root, 'askpass.sh');
  await writeFile(askpass, '#!/bin/sh\ncase "$1" in *Username*) printf x-access-token;; *) printf %s "$DEEPAUTO_FETCH_TOKEN";; esac\n', { mode: 0o700 });
  await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'protocol.file.allow=never', '-C', objects,
    'fetch', '--no-tags', '--depth=1', `https://github.com/${repository}.git`, request.commit], {
      env: { ...gitEnv, GIT_ASKPASS: askpass, DEEPAUTO_FETCH_TOKEN: session.accessToken }, timeout: 120_000,
    });
  session.accessToken = undefined;
  await rm(askpass, { force: true });
  const git = (args, limit) => run('git', ['-C', objects, ...args], { env: gitEnv, limit });
  let entries = parseTree(await git(['ls-tree', '-rz', request.commit], 4_000_000));
  const pathHash = path => createHash('sha256').update(path).digest('hex');
  const visited = new Set(checkpoint?.visitedPathHashes ?? []);
  attempted = [];
  const inspected = new Set(checkpoint?.inspectedScope ?? []);
  entries = entries.filter(entry => !inspected.has(entry.path) && !visited.has(pathHash(entry.path)));
  const terms = request.question.match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) ?? [];
  for (const [pattern, aliases] of [
    [/取消/, ['cancel', 'execution-user-control', 'job-lifecycle']],
    [/任务|调度|队列/, ['job', 'task', 'execute', 'queue']],
    [/飞书/, ['lark', 'feishu']], [/预算|分析/, ['repository-analysis']],
    [/权限|授权|身份/, ['authorization', 'oidc', 'oauth']],
    [/上下文|对话|确认/, ['conversation', 'plan']], [/回调/, ['callback', 'execution-service']],
  ]) if (pattern.test(request.question)) terms.push(...aliases);

  if (supportsSupplements) {
    const selection = await post('supplements', { action: 'selection' });
    if (selection.kind !== 'selection' || !Array.isArray(selection.terms) ||
        selection.terms.length > 64 || selection.terms.some(term => typeof term !== 'string' || !/^[a-z][a-z0-9_-]{2,63}$/.test(term)))
      throw new Error('Analysis selection unavailable');
    terms.push(...selection.terms);
  }
  entries = entries.sort((a, b) => {
    const score = item => terms.reduce((sum, term) => sum + (item.path.toLowerCase().includes(term.toLowerCase()) ? 4 : 0), /^(apps|packages)\//.test(item.path) ? 2 : item.path === 'README.md' ? 1 : 0);
    return score(b) - score(a) || a.path.localeCompare(b.path);
  });
  const source = []; inventory = new Map(); reasons = ['仅进行了静态源码分析，未运行测试、安装脚本、构建或服务。'];
  let blocked = 0;
  // Conservative byte bound leaves space for prompts, repeated request metadata and report generation.
  const maxBytes = Math.min(budget.maxSourceBytes, Math.max(0, Math.floor((budget.maxInputTokens - 7000 - Buffer.byteLength(JSON.stringify(checkpoint ?? {}))) * 0.55)), 180_000);
  for (const entry of entries) {
    if (usage.files >= Math.floor(budget.maxFiles * budget.softThreshold) || usage.sourceBytes >= maxBytes || usage.toolCalls >= Math.floor(budget.maxToolCalls * budget.softThreshold) || Date.now() >= deadline - 30_000) { budgetExhausted = true; break; }
    usage.toolCalls++;
    const size = Number((await git(['cat-file', '-s', entry.sha], 100)).toString('ascii').trim());
    if (!Number.isSafeInteger(size) || size < 1 || size > 64 * 1024) { attempted.push(pathHash(entry.path)); continue; }
    // A segment-specific capacity miss is pending work, not a permanent skip.
    if (size + usage.sourceBytes > maxBytes) { budgetExhausted = true; continue; }
    const bytes = await git(['cat-file', 'blob', entry.sha], 64 * 1024);
    let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { blocked++; attempted.push(pathHash(entry.path)); continue; }
    if (text.includes('\0') || sensitive(text)) { blocked++; attempted.push(pathHash(entry.path)); continue; }
    attempted.push(pathHash(entry.path));
    const lines = text.split('\n'); inventory.set(entry.path, lines.length);
    source.push({ path: entry.path, lines: lines.map((text, index) => `${index + 1}: ${text}`).join('\n') });
    usage.files++; usage.sourceBytes += bytes.length;
  }
  if (source.length < entries.length) { reasons.push('读取范围受到预算、文件类别、大小和筛选策略限制，未覆盖全仓库。'); }
  if (blocked) reasons.push('部分内容未通过安全读取检查；未保留相关路径或内容。');
  if (budgetExhausted) reasons.push('达到本档资源软阈值，停止扩展读取；本段报告不完整，可缩小问题或明确追加预算续接。');
  await post('view', { files: [...inventory].map(([path, lines]) => ({ path, lines })), sourceBytes: usage.sourceBytes, toolCalls: usage.toolCalls, softLimitReached: budgetExhausted, visitedPathHashes: attempted });
  await progress(bootstrap.attemptId, 'CHECKING', 2);
  let result = { status: 'incomplete', safeSummary: checkpoint?.safeSummary ?? '当前受控材料不足以完成分析，请缩小问题范围后继续。', evidence: checkpoint?.evidence ?? [], uncoveredReasons: reasons };
  if (source.length && Date.now() < deadline - 15_000) {
    const bridge = join(root, 'bridge'); await mkdir(bridge); await chmod(bridge, 0o755);
    const instructions = await readFile('.github/prompts/repository-analysis-v1.md', 'utf8');
    // 固定本次已登记的材料。补充正文只经 Gateway 合并，不写入工作流参数、文件或日志。
    const prompt = `${instructions}\n${JSON.stringify({ question: request.question, fixedCommit: request.commit, checkpoint, source })}`;
    const generate = async round => {
      const modelSession = await post('codex/session', {});
      if (supportsSupplements && modelSession.generation !== round) throw new Error('Analysis generation mismatch');
      let decision;
      server = http.createServer(async (incoming, outgoing) => {
        try {
          if (incoming.method !== 'POST' || incoming.url !== '/v1/responses') { outgoing.writeHead(404).end(); return; }
          let body = ''; for await (const chunk of incoming) { body += chunk.toString('utf8'); if (Buffer.byteLength(body) > 300_000) throw new Error('budget'); }
          const parsed = JSON.parse(body);
          if (parsed.tools?.length) { outgoing.writeHead(403).end(); return; }
          parsed.max_output_tokens = Math.min(2000, budget.maxOutputTokens - usage.outputTokens);
          const response = await fetch(`${gateway}/codex/analysis-proxy/v1/responses`, { method: 'POST',
            redirect: 'error', headers: { authorization: `Bearer ${modelSession.accessToken}`, 'content-type': 'application/json' },
            body: JSON.stringify(parsed), signal: AbortSignal.timeout(Math.min(120_000, Math.max(1, deadline - Date.now()))) });
          const reason = response.headers.get('x-deepauto-analysis-decision');
          if (response.status === 429 && (reason === 'model-budget' || !supportsSupplements)) decision = 'budget';
          if (response.status === 409 && round === 2 && reason === 'no-additions') decision = 'final';
          usage.inputTokens += Number(response.headers.get('x-deepauto-input-reserved') ?? 0);
          usage.outputTokens += Number(response.headers.get('x-deepauto-output-reserved') ?? 0);
          outgoing.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
          if (response.body) for await (const chunk of response.body) outgoing.write(chunk);
          outgoing.end();
        } catch { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); }
      });
      const socket = join(bridge, 'proxy.sock');
      await new Promise((done, reject) => server.once('error', reject).listen(socket, done));
      await chmod(socket, 0o666);
      container = `deepauto-analysis-${executionId}`;
      let output;
      try {
        output = await run('docker', ['run', '--rm', '--name', container, '--network', 'none', '--read-only',
          '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit', '128', '--memory', '1g', '--cpus', '2',
          '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m,mode=1777', '--mount', `type=bind,src=${bridge},dst=/bridge,readonly`,
          '-i', 'deepauto-analysis-model:local'], { input: prompt, limit: 100_000, timeout: Math.max(1, deadline - Date.now()) });
      } catch (error) {
        // 仅接受网关明确的调用前决定。上游失败、超时和缺少响应都不能回退成第一版。
        if (decision && Date.now() < deadline) return { decision };
        throw error;
      } finally {
        await new Promise(done => server.close(done));
        server = undefined;
      }
      if (decision) throw new Error('Analysis result contradicts proxy decision');
      const parsed = JSON.parse(output.toString('utf8'));
      const { status, safeSummary, evidence, uncoveredReasons } = parsed;
      const valid = (text, max) => typeof text === 'string' && text.trim().length > 0 && text.length <= max;
      if (!['completed', 'incomplete', 'failed'].includes(status) || !valid(safeSummary, 4000) ||
          !Array.isArray(evidence) || evidence.length > 100 || !Array.isArray(uncoveredReasons) ||
          uncoveredReasons.length > 50 || uncoveredReasons.some(reason => !valid(reason, 1000)) ||
          sensitive(JSON.stringify(parsed)) ||
          evidence.some(item => !valid(item.reason, 1000) || (!(checkpoint?.evidence ?? []).some(previous => JSON.stringify(previous) === JSON.stringify(item)) &&
            (!inventory.has(item.path) || !Number.isInteger(item.startLine) || !Number.isInteger(item.endLine) ||
             item.startLine < 1 || item.endLine < item.startLine || item.endLine > inventory.get(item.path)))) ||
          (status === 'completed' && !evidence.length) || (status === 'incomplete' && !uncoveredReasons.length))
        throw new Error('Analysis evidence invalid');
      return { report: { status, safeSummary, evidence, uncoveredReasons: [...uncoveredReasons, ...reasons] } };
    };
    const first = await generate(1);
    if (first.decision === 'budget') budgetExhausted = true;
    else {
      result = first.report;
      if (supportsSupplements && result.status !== 'failed') {
        const next = await post('supplements', { action: 'after-first' });
        if (next.kind !== 'final' && next.kind !== 'second') throw new Error('Invalid analysis decision');
        generation = 1;
        if (next.kind === 'second') {
          secondStarted = true;
          const second = await generate(2);
          if (second.report) {
            result = second.report;
            generation = result.status === 'failed' ? undefined : 2;
          } else if (second.decision !== 'budget' && second.decision !== 'final') throw new Error('Analysis generation unavailable');
        }
      }
    }
  }
  if (budgetExhausted && result.status !== 'failed') { result.status = 'incomplete'; result.uncoveredReasons.push('本段预算已到收尾阈值；未检查文件将在明确续接后继续。'); }
  result.uncoveredReasons = [...new Set(result.uncoveredReasons)].slice(0, 50);
  await progress(bootstrap.attemptId, 'DELIVERING', 3);
  const reportText = [`# Repository analysis`, `Commit: ${request.commit}`, `Status: ${result.status}`, result.safeSummary,
    ...result.evidence.map(item => `${item.path}:${item.startLine}-${item.endLine} ${item.reason}`), ...result.uncoveredReasons].join('\n\n');
  // Artifact upload is independent of the analysis result. Never retry the
  // model/callback because an optional file registration was unavailable.
  if (!bootstrap.feedback && result.status !== 'failed')
    await uploadTaskReport(Buffer.from(reportText, 'utf8'), { executionId, gateway }).catch(() => undefined);
  callbackStarted = true;
  await post('callback', { ...result, version: 'repository-analysis-result.v1', generation, repository,
    fixedCommit: request.commit, completedAt: new Date().toISOString(), inspectedScope: [...new Set([...(checkpoint?.inspectedScope ?? []), ...inventory.keys()])].slice(0,600), usedBudget: usage });
} catch {
  if (request?.commit && !callbackStarted) {
    const timedOut = !secondStarted && Number.isFinite(deadline) && Date.now() >= deadline;
    if (timedOut) await post('view', { files: [...inventory].map(([path, lines]) => ({ path, lines })), sourceBytes: usage.sourceBytes, toolCalls: usage.toolCalls, softLimitReached: true, visitedPathHashes: attempted }).catch(() => undefined);
    await post('callback', { version: 'repository-analysis-result.v1', status: timedOut ? 'incomplete' : 'failed',
      safeSummary: timedOut ? (checkpoint?.safeSummary ?? '本段达到时间上限，当前材料尚不足以形成可验证结论。') : '只读分析未能生成经过验证的报告。',
      evidence: timedOut ? checkpoint?.evidence ?? [] : [],
      inspectedScope: [...new Set([...(checkpoint?.inspectedScope ?? []), ...inventory.keys()])],
      uncoveredReasons: [timedOut ? '本段时间预算耗尽，未检查范围需在授权追加额度后继续。' : '隔离执行、受控读取、模型预算或证据校验未完成；未自动重试。'],
      repository, fixedCommit: request.commit, completedAt: new Date().toISOString(), usedBudget: usage }).catch(() => undefined);
  }
  process.exitCode = 1;
} finally {
  server?.close();
  if (container) await run('docker', ['kill', container], { timeout: 10_000, enforceDeadline: false }).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
