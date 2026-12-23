#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

type HookInput = {
  cwd?: string;
  hook_event_name?: string;
  session_id?: string;
  tool_input?: unknown;
};

type ContextRule = {
  id: string;
  prefixes: string[];
  message: string;
};

type PathRule = {
  file: string;
  paths: string[];
  body: string;
};

const contextRules: ContextRule[] = [
  {
    id: 'gateway',
    prefixes: ['apps/gateway/'],
    message:
      'Gateway change: read `docs/03-unified-agent-architecture.md` and `docs/05-cli-runtime-github-actions-harness-architecture.md`. Preserve webhook signature verification, member/repository authorization, OIDC, callback, and credential boundaries.',
  },
  {
    id: 'worker-runtime',
    prefixes: ['apps/worker/', 'packages/runner-manager/'],
    message:
      'Worker or runner change: read `docs/05-cli-runtime-github-actions-harness-architecture.md` and `docs/07-testing-validation-implementation-plan.md`. Preserve Job/Attempt/Execution transitions, conversation locks, cancellation, timeout, and PR-only delivery.',
  },
  {
    id: 'github',
    prefixes: ['packages/github/', '.github/'],
    message:
      'GitHub integration change: read `docs/03-unified-agent-architecture.md` and `docs/05-cli-runtime-github-actions-harness-architecture.md`. Do not expose app credentials, OIDC tokens, callback claims, or proxy tokens in logs, workflow inputs, or repository variables.',
  },
  {
    id: 'persistence',
    prefixes: ['packages/db/', 'tests/integration/'],
    message:
      'Persistence or integration change: read `docs/03-unified-agent-architecture.md` and `docs/07-testing-validation-implementation-plan.md`. PostgreSQL is the source of truth; preserve idempotency, transactions, outbox delivery, and cross-workspace isolation.',
  },
  {
    id: 'documentation',
    prefixes: ['docs/'],
    message:
      'Documentation change: keep decisions, invariants, and troubleshooting entry points current. Do not duplicate volatile file inventories, command lists, credentials, or implementation details that the code already establishes.',
  },
];

const input = readInput();
const root = findRepoRoot(input.cwd ?? process.cwd());
if (!root) process.exit(0);

if (input.hook_event_name === 'SessionStart') {
  printContext(
    'SessionStart',
    [
      'DeepAuto project context is active.',
      'This repository uses `.codex` only for local context and delivery-safety reminders. Hooks do not run tests, read environment files, access credentials, or perform remote operations.',
      'Path-scoped rules in `.claude/rules/` are injected only after a supported Codex tool touches a matching path. They supplement, and never replace, root or package `AGENTS.md` rules and code-enforced safety checks.',
      'The project testing pause is lifted only for the explicitly authorized first Phase 1 L0 acceptance run (baseline checks and groups A-F). Respect any active session pause.',
      'For L0, use an isolated copy, synthetic data, dedicated loopback PostgreSQL and Redis, and mocked external services. L0 does not authorize live GitHub Actions, model, Feishu or production access.',
      'Report unrun checks as NOT RUN. Never claim a pass without evidence.',
      'Read only the architecture documents relevant to the files you change.',
    ].join('\n'),
  );
  process.exit(0);
}

if (input.hook_event_name !== 'PostToolUse') process.exit(0);

const touchedPaths = collectTouchedPaths(input, root);
if (touchedPaths.length === 0) process.exit(0);

const matchingContextRules = contextRules.filter((rule) =>
  rule.prefixes.some((prefix) =>
    touchedPaths.some((touchedPath) => touchedPath.startsWith(prefix)),
  ),
);
const matchingPathRules = loadPathRules(root).filter((rule) =>
  rule.paths.some((rulePath) =>
    touchedPaths.some((touchedPath) => matchesRulePath(touchedPath, rulePath)),
  ),
);

if (matchingContextRules.length === 0 && matchingPathRules.length === 0) {
  process.exit(0);
}

const seen = readSeen(root, input);
const newContextRules = matchingContextRules.filter(
  (rule) => !seen.has(rule.id),
);
const newPathRules = matchingPathRules.filter(
  (rule) => !seen.has(`path-rule:${rule.file}`),
);

if (newContextRules.length === 0 && newPathRules.length === 0) {
  process.exit(0);
}

for (const rule of newContextRules) seen.add(rule.id);
for (const rule of newPathRules) seen.add(`path-rule:${rule.file}`);
writeSeen(root, input, seen);

printContext(
  'PostToolUse',
  [
    '# DeepAuto context reminder',
    ...newContextRules.map((rule) => rule.message),
    ...(newPathRules.length > 0
      ? [
          '# DeepAuto path rule reminder',
          'A supported Codex tool touched paths covered by the following `.claude/rules` files. Apply them for the rest of this session. Each path rule is injected at most once per Codex session.',
          ...newPathRules.flatMap((rule) => [
            `## ${rule.file}`,
            rule.body,
          ]),
        ]
      : []),
  ].join('\n\n'),
);

function readInput(): HookInput {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    return raw ? (JSON.parse(raw) as HookInput) : {};
  } catch {
    return {};
  }
}

function findRepoRoot(startDirectory: string): string | null {
  let current = path.resolve(startDirectory);
  while (true) {
    if (existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function loadPathRules(rootDirectory: string): PathRule[] {
  const rulesDirectory = path.join(rootDirectory, '.claude', 'rules');
  if (!existsSync(rulesDirectory)) return [];

  return readdirSync(rulesDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => {
      const absolutePath = path.join(rulesDirectory, entry.name);
      const markdown = readFileSync(absolutePath, 'utf8');
      return {
        file: normalizePath(path.relative(rootDirectory, absolutePath)),
        paths: parseFrontmatterPaths(markdown),
        body: stripFrontmatter(markdown).trim(),
      };
    })
    .filter((rule) => rule.paths.length > 0 && rule.body.length > 0)
    .sort((left, right) => left.file.localeCompare(right.file));
}

function parseFrontmatterPaths(markdown: string): string[] {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return [];

  const paths: string[] = [];
  let inPaths = false;
  for (const line of match[1].split(/\r?\n/)) {
    if (/^\s*paths\s*:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths && /^\S/.test(line)) {
      inPaths = false;
    }
    if (!inPaths) continue;

    const item = line.match(/^\s*-\s*["']?(.+?)["']?\s*$/);
    if (item) paths.push(normalizePath(item[1]));
  }
  return paths;
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
}

function collectTouchedPaths(inputValue: HookInput, rootDirectory: string): string[] {
  const values: string[] = [];
  collectStrings(inputValue.tool_input, values);

  const paths = new Set<string>();
  for (const value of values) {
    const directPath = normalizeCandidatePath(
      value,
      inputValue.cwd ?? rootDirectory,
      rootDirectory,
    );
    if (directPath && !/\s/.test(value)) paths.add(directPath);

    for (const candidate of extractPathsFromText(value)) {
      const normalized = normalizeCandidatePath(
        candidate,
        inputValue.cwd ?? rootDirectory,
        rootDirectory,
      );
      if (normalized) paths.add(normalized);
    }
  }
  return [...paths];
}

function collectStrings(value: unknown, output: string[]): void {
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectStrings(item, output));
    return;
  }
  if (value && typeof value === 'object') {
    Object.values(value).forEach((item) => collectStrings(item, output));
  }
}

function extractPathsFromText(text: string): string[] {
  const paths = new Set<string>();

  for (const match of text.matchAll(
    /\*\*\* (?:Add|Update|Delete) File:\s+([^\n]+)/g,
  )) {
    paths.add(match[1].trim());
  }

  for (const match of text.matchAll(/\+\+\+ b\/([^\s]+)|--- a\/([^\s]+)/g)) {
    paths.add((match[1] ?? match[2]).trim());
  }

  const tokenPattern =
    /(?:^|[\s"'`([{<])((?:\.{1,2}\/|\/)?(?:[\w.@+-]+\/)+[\w.@+*?[\]{}!(),:=-]+|(?:\.claude|\.github|\.codex|apps|packages|docs|resources|scripts)\/[\w./@+*?[\]{}!(),:=-]+)/g;
  for (const match of text.matchAll(tokenPattern)) {
    paths.add(match[1].replace(/[),.;:]+$/, ''));
  }

  return [...paths];
}

function normalizeCandidatePath(
  candidate: string,
  cwd: string,
  rootDirectory: string,
): string | null {
  const cleaned = candidate.trim();
  if (!cleaned || looksLikeUrl(cleaned) || cleaned.includes('..')) return null;

  const withoutLine = cleaned.replace(/:\d+(?::\d+)?$/, '');
  const absolute = path.isAbsolute(withoutLine)
    ? path.normalize(withoutLine)
    : path.normalize(path.join(cwd, withoutLine));
  const relative = normalizePath(path.relative(rootDirectory, absolute));

  if (
    relative.startsWith('../') ||
    relative === '..' ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative;
}

function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function matchesRulePath(touchedPath: string, rulePath: string): boolean {
  const normalizedTouched = normalizePath(touchedPath);
  const normalizedRule = normalizePath(rulePath);

  if (globToRegExp(normalizedRule).test(normalizedTouched)) return true;

  const staticPrefix = normalizedRule.split(/[*?[{]/, 1)[0].replace(/\/+$/, '');
  return (
    staticPrefix.length > 0 &&
    (normalizedTouched === staticPrefix ||
      normalizedTouched.startsWith(`${staticPrefix}/`) ||
      staticPrefix.startsWith(`${normalizedTouched}/`))
  );
}

function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    const next = glob[index + 1];
    if (character === '*' && next === '*') {
      source += '.*';
      index += 1;
    } else if (character === '*') {
      source += '[^/]*';
    } else if (character === '?') {
      source += '[^/]';
    } else {
      source += escapeRegExp(character);
    }
  }
  return new RegExp(`^${source}$`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

function normalizePath(value: string): string {
  return value
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
}

function cachePath(rootDirectory: string, hookInput: HookInput): string {
  const session = hookInput.session_id ?? hookInput.cwd ?? 'unknown-session';
  const hash = createHash('sha256').update(session).digest('hex').slice(0, 16);
  return path.join(rootDirectory, '.codex', 'tmp', 'context', `${hash}.json`);
}

function readSeen(rootDirectory: string, hookInput: HookInput): Set<string> {
  try {
    const parsed = JSON.parse(
      readFileSync(cachePath(rootDirectory, hookInput), 'utf8'),
    ) as { seen?: string[] };
    return new Set(parsed.seen ?? []);
  } catch {
    return new Set();
  }
}

function writeSeen(
  rootDirectory: string,
  hookInput: HookInput,
  seen: Set<string>,
): void {
  const file = cachePath(rootDirectory, hookInput);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ seen: [...seen].sort() })}\n`, {
    mode: 0o600,
  });
}

function printContext(
  eventName: 'SessionStart' | 'PostToolUse',
  additionalContext: string,
): void {
  process.stdout.write(
    `${JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext } })}\n`,
  );
}
