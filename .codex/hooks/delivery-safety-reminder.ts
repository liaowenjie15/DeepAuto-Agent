#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type HookInput = {
  cwd?: string;
  hook_event_name?: string;
  session_id?: string;
  tool_input?: unknown;
};

const REMINDER = [
  '# DeepAuto delivery-safety reminder',
  '',
  '【根因与交付自检 · 本 session 仅此一次 · 刚才的命令已正常执行，这不是报错】',
  '你正在将改动推向远端或 Pull Request。继续前，确认以下四项：',
  '1. 根因证据：能否指出“输入或外部事件 → 具体代码、契约或状态转换 → 错误结果”的完整因果链？只有“可能是某处有问题”的猜测，不是根因证据。',
  '2. 方案位置：这次改动是否落在根因，而不是在下游吞异常、盲目重试、加入默认值、放宽授权、跳过校验、补偿状态，或仅堆叠提示词？这些做法不能替代根因修复。',
  '3. 安全边界：身份、工作区、授权、所有权、幂等、审计、队列、执行状态和外部副作用是否仍闭环？不得削弱 webhook 验签、OIDC、凭据、回调或状态机边界，也不得泄露 token、claim、私钥、连接串或上游 API key。',
  '4. 交付与验证：若本质只是日志、取证、临时绕过或风险缓解，必须如实说明它不是最终修复，并说明证据缺口及所需协助。交付仍须 PR-only；验证必须区分已运行、失败、受阻与 NOT RUN，且不可把本地 L0 结果表述为端到端或生产通过。',
  '自检不过：继续调查或补充修复后再追加提交。自检通过：继续既定流程，无需回应本提醒。',
].join('\n');

const input = readInput();
if (input.hook_event_name !== 'PostToolUse') {
  process.exit(0);
}

const root = findRepoRoot(input.cwd ?? process.cwd());
if (!root || !hasDeliveryCommand(input.tool_input)) {
  process.exit(0);
}

const marker = markerPath(root, input);
if (existsSync(marker)) {
  process.exit(0);
}

// This is a fail-soft reminder, not a delivery control. A cache-write failure must
// not turn a completed push or PR creation into a tool-flow failure.
try {
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
} catch {
  process.exit(0);
}

process.stdout.write(
  `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: REMINDER,
    },
  })}\n`,
);

function readInput(): HookInput {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    return raw ? (JSON.parse(raw) as HookInput) : {};
  } catch {
    return {};
  }
}

function findRepoRoot(start: string): string | null {
  let current = path.resolve(start);
  while (true) {
    if (existsSync(path.join(current, '.git'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function hasDeliveryCommand(toolInput: unknown): boolean {
  const commands: string[] = [];
  collectCommandStrings(toolInput, commands, true);
  return commands.some((command) =>
    splitShellCommands(command).some((tokens) => isDeliveryCommand(tokens)),
  );
}

function collectCommandStrings(
  value: unknown,
  output: string[],
  isRoot = false,
): void {
  if (typeof value === 'string') {
    if (isRoot) {
      output.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectCommandStrings(item, output);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if ((key === 'command' || key === 'cmd') && typeof item === 'string') {
        output.push(item);
      } else {
        collectCommandStrings(item, output);
      }
    }
  }
}

function splitShellCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flushWord = () => {
    if (word) {
      words.push(word);
      word = '';
    }
  };
  const flushCommand = () => {
    flushWord();
    if (words.length > 0) {
      commands.push(words);
      words = [];
    }
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (escaped) {
      word += character;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (character === "'") quote = null;
      else word += character;
      continue;
    }
    if (quote === '"') {
      if (character === '"') quote = null;
      else if (character === '\\' && command[index + 1] === '"') escaped = true;
      else word += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '\\') {
      escaped = true;
    } else if (character === '#' && !word) {
      while (index + 1 < command.length && command[index + 1] !== '\n') {
        index += 1;
      }
    } else if (
      character === ';' ||
      character === '\n' ||
      character === '|' ||
      character === '&'
    ) {
      flushCommand();
      if (
        (character === '|' || character === '&') &&
        command[index + 1] === character
      ) {
        index += 1;
      }
    } else if (/\s/.test(character)) {
      flushWord();
    } else {
      word += character;
    }
  }
  flushCommand();
  return commands;
}

function isDeliveryCommand(tokens: string[]): boolean {
  const executableIndex = skipCommandPrefixes(tokens);
  const executable = path.basename(tokens[executableIndex] ?? '');
  if (executable === 'git') {
    return (
      nextCliToken(tokens, executableIndex + 1, new Set(['-C', '-c'])) === 'push'
    );
  }
  if (executable !== 'gh') {
    return false;
  }
  const subcommandIndex = skipCliOptions(
    tokens,
    executableIndex + 1,
    new Set(['--repo', '-R']),
  );
  return (
    tokens[subcommandIndex] === 'pr' && tokens[subcommandIndex + 1] === 'create'
  );
}

function skipCommandPrefixes(tokens: string[]): number {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
    } else if (['command', 'exec'].includes(token)) {
      index += 1;
    } else if (token === 'env') {
      index += 1;
    } else if (token === '-u' || token === '--unset') {
      index += 2;
    } else if (token.startsWith('-')) {
      index += 1;
    } else {
      break;
    }
  }
  return index;
}

function nextCliToken(
  tokens: string[],
  start: number,
  optionsWithValue: Set<string>,
): string | undefined {
  return tokens[skipCliOptions(tokens, start, optionsWithValue)];
}

function skipCliOptions(
  tokens: string[],
  start: number,
  optionsWithValue: Set<string>,
): number {
  let index = start;
  while (index < tokens.length && tokens[index].startsWith('-')) {
    const option = tokens[index];
    if (option === '--') {
      return index + 1;
    }
    if (optionsWithValue.has(option) && !option.includes('=')) {
      index += 1;
    }
    index += 1;
  }
  return index;
}

function markerPath(root: string, hookInput: HookInput): string {
  const session = hookInput.session_id ?? hookInput.cwd ?? 'unknown-session';
  const hash = createHash('sha256').update(session).digest('hex').slice(0, 16);
  return path.join(root, '.codex', 'tmp', 'delivery-safety', `${hash}.marker`);
}
