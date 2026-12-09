import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const [stateDir, baseRef] = process.argv.slice(2);
if (!stateDir || !isAbsolute(stateDir) || !/^origin\/[A-Za-z0-9._/-]+$/.test(baseRef ?? '')) {
  throw new Error('Code task postflight identity is invalid');
}
const cwd = process.cwd();
const checkHome = join(stateDir, 'check-home');
await mkdir(checkHome, { recursive: true, mode: 0o700 });
const environment = Object.fromEntries(
  ['PATH', 'LANG', 'LC_ALL', 'TMPDIR'].flatMap((key) =>
    process.env[key] ? [[key, process.env[key]]] : []),
);
environment.HOME = checkHome;
environment.CI = 'true';
environment.NO_COLOR = '1';

function run(command, args, { timeoutMs = 6 * 60_000, capture = false } = {}) {
  return new Promise((resolve) => {
    const output = [];
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd, env: environment,
      stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'],
    });
    child.stdout?.on('data', (chunk) => output.push(chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    }, timeoutMs);
    const finish = (exitCode, reasonCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, reasonCode, output: Buffer.concat(output) });
    };
    child.once('error', () => finish(125, 'runner_error'));
    child.once('close', (code) => finish(timedOut ? 124 : code ?? 125,
      timedOut ? 'timed_out' : code === null ? 'runner_error' : undefined));
  });
}

function manager() {
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return 'bun';
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(cwd, 'package-lock.json'))) return 'npm';
  return null;
}

function executableAvailable(name) {
  return (environment.PATH ?? '').split(':').some((directory) =>
    existsSync(join(directory, name)));
}

function check(name, command, status, exitCode, reasonCode) {
  return { source: 'agent', name, command, status,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(reasonCode ? { reasonCode } : {}) };
}

async function projectChecks() {
  const packageManager = manager();
  let packageJson;
  try { packageJson = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')); }
  catch { packageJson = null; }
  if (!packageManager || !packageJson || !packageJson.scripts ||
    typeof packageJson.scripts !== 'object' || Array.isArray(packageJson.scripts)) {
    return [check('project_checks', 'project checks', 'not_run', undefined, 'not_configured')];
  }
  const scripts = packageJson.scripts;
  const install = packageManager === 'bun'
    ? ['install', '--frozen-lockfile']
    : packageManager === 'npm'
      ? ['ci', '--ignore-scripts']
      : ['install', '--frozen-lockfile'];
  const installCommand = `${packageManager} ${install.join(' ')}`;
  if (!executableAvailable(packageManager)) {
    return [check('dependency_install', installCommand, 'not_run', undefined, 'tool_unavailable')];
  }
  const installed = await run(packageManager, install, { timeoutMs: 8 * 60_000 });
  const checks = [check('dependency_install', installCommand,
    installed.exitCode === 0 ? 'passed' : 'failed', installed.exitCode,
    installed.reasonCode)];
  const targets = [
    ['lint', 'lint'],
    ['typecheck', 'typecheck'],
    ['build', 'build'],
    ['unit_tests', typeof scripts['test:unit'] === 'string' ? 'test:unit' : 'test'],
    ['integration_tests', 'test:integration'],
  ];
  for (const [name, script] of targets) {
    const command = `${packageManager} run ${script}`;
    if (typeof scripts[script] !== 'string') {
      checks.push(check(name, command, 'not_run', undefined, 'not_configured'));
      continue;
    }
    if (name === 'integration_tests' &&
      (existsSync(join(cwd, 'compose.test.yaml')) ||
        existsSync(join(cwd, 'compose.test.yml')))) {
      checks.push(check(name, command, 'not_run', undefined, 'requires_external_services'));
      continue;
    }
    if (installed.exitCode !== 0) {
      checks.push(check(name, command, 'not_run', undefined, 'dependency_install_failed'));
      continue;
    }
    const outcome = await run(packageManager, ['run', script]);
    checks.push(check(name, command, outcome.exitCode === 0 ? 'passed' : 'failed',
      outcome.exitCode, outcome.reasonCode));
  }
  return checks;
}

async function git(...args) {
  const result = await run('git', args, { capture: true, timeoutMs: 5 * 60_000 });
  if (result.exitCode !== 0) throw new Error('Code task Git inspection failed');
  return result.output;
}

async function fullDiffHash() {
  const hash = createHash('sha256');
  const child = spawn('git', ['diff', '--full-index', '--no-ext-diff',
    '--no-textconv', baseRef], {
    cwd, env: environment, stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.stdout.on('data', (chunk) => hash.update(chunk));
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (exitCode !== 0) throw new Error('Code task full diff inspection failed');
  return hash.digest('hex');
}

function changedFiles(buffer) {
  const records = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    .split('\0').filter(Boolean);
  const files = [];
  for (let index = 0; index < records.length;) {
    const status = records[index++];
    const oldPath = records[index++];
    const path = /^[RC]/.test(status ?? '') ? records[index++] : oldPath;
    if (!status || !path) throw new Error('Code task file manifest invalid');
    files.push({ status, path });
  }
  return files;
}

const testPath = /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$/i;
const sourcePath = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|rb|php|sql)$/i;
const sensitiveAssessment = /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:postgres(?:ql)?|mysql|mongodb):\/\/\S+|\b(?:ghp_|github_pat_|sk-)[A-Za-z0-9_-]+|\b(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;

async function agentDecision(diffSha256) {
  let value;
  try {
    value = JSON.parse(await readFile(join(stateDir, 'agent-final.json'), 'utf8'));
  } catch { return null; }
  if (!value || typeof value !== 'object' || value.diffSha256 !== diffSha256 ||
    !['tests_changed', 'not_needed', 'missing'].includes(value.testDecision) ||
    typeof value.testReason !== 'string' ||
    value.testReason.trim().length < (value.testDecision === 'tests_changed' ? 8 : 20) ||
    value.testReason.length > 500 || sensitiveAssessment.test(value.testReason) ||
    !Array.isArray(value.testScenarios) || value.testScenarios.length > 20 ||
    value.testScenarios.some((item) => typeof item !== 'string' ||
      item.length < 3 || item.length > 500 || sensitiveAssessment.test(item))) return null;
  return value;
}

let checks;
let assessment;
try {
  checks = await projectChecks();
  await git('add', '-N', '--all');
  const diffSha256 = await fullDiffHash();
  const files = changedFiles(await git('diff', '--name-status', '-z', '--find-renames', baseRef));
  const production = files.filter((file) => sourcePath.test(file.path) && !testPath.test(file.path));
  const tests = files.filter((file) => testPath.test(file.path) && !/^D/.test(file.status));
  const decision = await agentDecision(diffSha256);
  const scenarioCount = decision?.testScenarios.length ?? 0;
  let status;
  let reasonCode;
  if (production.length === 0 && tests.length > 0) {
    status = 'tests_changed'; reasonCode = 'tests_changed';
  } else if (production.length === 0) {
    status = 'not_needed'; reasonCode = 'no_production_change';
  } else if (!decision || scenarioCount === 0) {
    status = 'not_assessed'; reasonCode = 'assessment_unavailable';
  } else if (decision.testDecision === 'missing') {
    status = 'missing'; reasonCode = 'missing_tests';
  } else if (tests.length > 0 && decision.testDecision === 'tests_changed') {
    status = 'tests_changed'; reasonCode = 'tests_changed';
  } else if (tests.length === 0 && decision.testDecision === 'not_needed') {
    status = 'not_needed'; reasonCode = 'agent_exemption';
  } else {
    status = 'not_assessed'; reasonCode = 'assessment_unavailable';
  }
  assessment = {
    status, reasonCode, diffSha256, productionFileCount: production.length,
    testFileCount: tests.length, scenarioCount,
    scenarios: decision?.testScenarios ?? [],
    ...((reasonCode === 'agent_exemption' || reasonCode === 'missing_tests') && decision
      ? { reason: decision.testReason } : {}),
  };
  const validationOk = !checks.some((item) => item.status === 'failed') &&
    status !== 'missing' && status !== 'not_assessed';
  await writeFile(join(stateDir, 'postflight.json'),
    JSON.stringify({ checks, testAssessment: assessment, validationOk }),
    { mode: 0o600 });
} finally {
  await rm(join(stateDir, 'agent-final.json'), { force: true });
}
