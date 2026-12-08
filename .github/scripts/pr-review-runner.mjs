import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

const gateway = process.env.DEEPAUTO_GATEWAY_URL?.replace(/\/$/, '');
const executionId = process.env.DEEPAUTO_REVIEW_EXECUTION_ID;
if (!gateway?.startsWith('https://') || !executionId) process.exit(1);
const root = await mkdtemp(join(tmpdir(), 'deepauto-review-'));
const checkout = process.cwd();
const shaPattern = /^[a-f0-9]{40}$/i;
const sensitive = /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b|\b(?:password|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*['"]?[^\s'";,]{8,}|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;

async function run(command, args, options = {}) {
  const chunks = [];
  const child = spawn(command, args, {
    cwd: options.cwd ?? checkout,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  const code = await new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', done);
  });
  if (code !== 0) throw new Error('Review subprocess failed');
  return Buffer.concat(chunks);
}

async function oidc() {
  const response = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=deepauto-actions`, {
    headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  if (!response.ok) throw new Error('Review OIDC request failed');
  const payload = await response.json();
  if (typeof payload.value !== 'string') throw new Error('Review OIDC response invalid');
  return payload.value;
}

async function gatewayPost(path, body) {
  const response = await fetch(`${gateway}/github/actions/pr-reviews/${encodeURIComponent(executionId)}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await oidc()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Review Gateway request failed');
  return response.json();
}

function parseRawFiles(raw) {
  const records = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0');
  if (records.at(-1) === '') records.pop();
  const files = [];
  for (let index = 0; index < records.length;) {
    const header = records[index++];
    const match = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])/.exec(header ?? '');
    const oldPath = records[index++];
    const path = match?.[3] === 'R' || match?.[3] === 'C'
      ? records[index++] : oldPath;
    if (!match || !path) throw new Error('Review diff manifest invalid');
    files.push({ path, submodule: match[1] === '160000' || match[2] === '160000' });
  }
  return files;
}

function splitPatches(diff) {
  const starts = [...diff.matchAll(/^diff --git /gm)].map((match) => match.index);
  return starts.map((start, index) => diff.slice(start, starts[index + 1] ?? diff.length));
}

function safePath(base, path) {
  const target = resolve(base, path);
  if (!target.startsWith(`${resolve(base)}${sep}`)) throw new Error('Review path invalid');
  return target;
}

function chunksOf(value, size = 40_000) {
  const chunks = [];
  let chunk = '';
  for (const character of value) {
    if (chunk.length + character.length > size) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

async function fetchFixedCommits(bootstrap) {
  if (!shaPattern.test(bootstrap.baseSha) || !shaPattern.test(bootstrap.headSha) ||
    bootstrap.repositoryFullName !== process.env.GITHUB_REPOSITORY ||
    !/^[1-9]\d*$/.test(String(bootstrap.pullRequestNumber))) {
    throw new Error('Review bootstrap identity invalid');
  }
  const askpass = join(root, 'askpass.sh');
  const session = await gatewayPost('repository/session', {});
  if (typeof session.accessToken !== 'string' || !session.accessToken) {
    throw new Error('Review repository session invalid');
  }
  await writeFile(askpass, '#!/bin/sh\ncase "$1" in *Username*) printf x-access-token;; *) printf %s "$DEEPAUTO_FETCH_TOKEN";; esac\n', { mode: 0o700 });
  const env = { ...process.env, DEEPAUTO_FETCH_TOKEN: session.accessToken,
    GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0' };
  try {
    await run('git', ['fetch', '--no-tags', 'origin', bootstrap.baseSha,
      bootstrap.headSha, `refs/pull/${bootstrap.pullRequestNumber}/head`], { env });
  } finally {
    await rm(askpass, { force: true });
  }
  await run('git', ['cat-file', '-e', `${bootstrap.baseSha}^{commit}`]);
  await run('git', ['cat-file', '-e', `${bootstrap.headSha}^{commit}`]);
}

async function stageRelatedSource(workspace, headSha) {
  const paths = (await run('git', ['ls-tree', '-r', '-z', '--name-only', headSha]))
    .toString('utf8').split('\0').filter(Boolean);
  for (const path of paths) {
    if (!/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|vue|svelte|sql)$/i.test(path)) continue;
    try {
      const source = await run('git', ['show', `${headSha}:${path}`]);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(source);
      if (text.includes('\0') || sensitive.test(text)) continue;
      const target = safePath(join(workspace, 'source'), path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, text, { mode: 0o600 });
    } catch {
      // Unavailable or unsafe source remains outside the model workspace.
    }
  }
}

async function reviewChunk(workspace, path, chunk, part, total) {
  await writeFile(join(workspace, 'patch.txt'), chunk, { mode: 0o600 });
  const session = await gatewayPost('codex/session', {});
  if (!session.baseUrl?.startsWith('https://') || !session.accessToken) throw new Error('Review model session invalid');
  const codexHome = join(root, 'codex-home');
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await writeFile(join(codexHome, 'config.toml'),
    `model_provider = "deepauto"\n[model_providers.deepauto]\nname = "DeepAuto review proxy"\nwire_api = "responses"\nrequires_openai_auth = false\nbase_url = "${session.baseUrl}"\nenv_key = "DEEPAUTO_CODEX_PROXY_TOKEN"\n`, { mode: 0o600 });
  const output = join(root, 'chunk-result.json');
  const prompt = `Review patch.txt completely (part ${part} of ${total} for ${path}). The source/ directory contains staged code, callers and tests for context; read relevant files as needed. Do not run code or read credentials. Return one JSON object with keys findings (array of {category, severity, path, line?, startLine?, body, suggestion?}) and testGaps (array of {path, behavior, suggestedTestPath?}). Use only changed paths, concise safe text, and no secrets or personal data. If the patch cannot be fully reviewed, return {"incomplete":true,"findings":[],"testGaps":[]}. No Markdown.`;
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'].flatMap((key) =>
    process.env[key] ? [[key, process.env[key]]] : []));
  env.HOME = join(root, 'model-home');
  await mkdir(env.HOME, { recursive: true, mode: 0o700 });
  env.CODEX_HOME = codexHome;
  env.DEEPAUTO_CODEX_PROXY_TOKEN = session.accessToken;
  await run('codex', ['exec', '--ephemeral', '--sandbox', 'read-only',
    '--cd', workspace, '--output-last-message', output, prompt], { cwd: workspace, env });
  const parsed = JSON.parse(await readFile(output, 'utf8'));
  await rm(output, { force: true });
  if (parsed.incomplete === true || !Array.isArray(parsed.findings) ||
    !Array.isArray(parsed.testGaps) ||
    parsed.findings.some((item) => item.path !== path || sensitive.test(JSON.stringify(item))) ||
    parsed.testGaps.some((item) => item.path !== path || sensitive.test(JSON.stringify(item)))) {
    throw new Error('Review chunk result invalid');
  }
  return parsed;
}

let bootstrapped = false;
try {
  const bootstrap = JSON.parse(await readFile(
    join(process.env.RUNNER_TEMP, 'deepauto-review-bootstrap.json'), 'utf8'));
  bootstrapped = true;
  await fetchFixedCommits(bootstrap);
  const mergeBase = (await run('git', ['merge-base', bootstrap.baseSha, bootstrap.headSha])).toString('ascii').trim();
  if (!shaPattern.test(mergeBase)) throw new Error('Review merge base invalid');
  const args = ['--no-ext-diff', '--no-textconv', '--find-renames', '--no-color', '--submodule=short', mergeBase, bootstrap.headSha];
  const diffBytes = await run('git', ['diff', '--full-index', ...args]);
  const diff = new TextDecoder('utf-8', { fatal: true }).decode(diffBytes);
  const raw = parseRawFiles(await run('git', ['diff', '--raw', '-z', ...args]));
  const patches = splitPatches(diff);
  if (!raw.length || raw.length !== patches.length) throw new Error('Review diff manifest invalid');
  if (raw.some((file) => sensitive.test(file.path))) {
    throw new Error('Review path contains sensitive content');
  }
  const subject = {
    schemaVersion: 1, workspaceId: bootstrap.workspaceId, actorId: bootstrap.actorId,
    repositoryId: bootstrap.repositoryId, pullRequestNumber: bootstrap.pullRequestNumber,
    baseSha: bootstrap.baseSha, headSha: bootstrap.headSha,
    diffSha256: createHash('sha256').update(diffBytes).digest('hex'), changedFiles: [],
  };
  const coverage = [];
  const findings = [];
  const testGaps = [];
  const workspace = join(root, 'materials');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await stageRelatedSource(workspace, bootstrap.headSha);
  for (let index = 0; index < raw.length; index++) {
    const file = raw[index];
    const patch = patches[index];
    const kind = file.submodule ? 'submodule'
      : /^Binary files .+ differ$/m.test(patch) ? 'binary'
      : sensitive.test(patch) ? 'unavailable' : 'text';
    subject.changedFiles.push({ path: file.path, kind });
    if (kind !== 'text') {
      coverage.push({ path: file.path, status: 'not_reviewed', reason:
        kind === 'unavailable' ? 'Sensitive content was excluded from model review'
          : `${kind} content cannot be reviewed as text` });
      continue;
    }
    let reviewed = true;
    const segments = chunksOf(patch);
    for (const [part, chunk] of segments.entries()) {
      try {
        const outcome = await reviewChunk(workspace, file.path, chunk,
          part + 1, segments.length);
        findings.push(...outcome.findings);
        testGaps.push(...outcome.testGaps);
      } catch {
        reviewed = false;
      }
    }
    coverage.push(reviewed
      ? { path: file.path, status: 'reviewed' }
      : { path: file.path, status: 'not_reviewed', reason: 'At least one diff segment could not be reviewed' });
  }
  const complete = coverage.every((item) => item.status === 'reviewed');
  await gatewayPost('callback', { result: {
    subject, status: complete ? 'completed' : 'incomplete',
    ...(complete ? {} : { statusReason: 'Some changed content was not fully reviewed' }),
    coverage, findings, testGaps,
    checks: [{ source: 'agent', name: 'project checks', status: 'not_run',
      reason: 'Read-only PR review did not execute repository code' }],
  } });
} catch {
  if (bootstrapped) {
    try { await gatewayPost('callback', { workflowFailure: true }); } catch {}
  }
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}
