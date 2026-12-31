import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { executionProfile } from '../packages/contracts/src/execution-profile';
import { executionMatrix } from '../tests/fixtures/execution-matrix';
import { checkExecutionWorkflow } from './execution-profile-checks';

function read(path: string) {
  return readFileSync(resolve(import.meta.dir, '..', path), 'utf8');
}

for (const row of executionMatrix) {
  test(`P2-A07: ${row.id} checks the executing job, exact title and dispatch surface`, () => {
    const profile = executionProfile(row.id);
    const path = `.github/workflows/${row.workflow}`;
    const original = read(path);
    expect(checkExecutionWorkflow(profile, read)).toEqual([]);
    const timeout = `timeout-minutes: ${row.minutes}`;
    for (const [before, after] of [
      [`run-name: ${row.title}`, `run-name: ${row.title} extra`],
      ['workflow_dispatch:', 'push: {}\n  workflow_dispatch:'],
      ['bootstrap_capability:', 'other_input:'],
      ['required: true', 'required: false'],
      ['type: string', 'type: boolean'],
      [
        'inputs:\n',
        'inputs:\n      extra: { required: false, type: string }\n',
      ],
      [timeout, 'timeout-minutes: 1'],
      ['id-token: write', 'id-token: read'],
      ['permissions: {}', 'permissions: {contents: write}'],
      [
        row.id.startsWith('codex.')
          ? "github.run_attempt == '1'"
          : 'vars.DEEPAUTO_GATEWAY_URL',
        row.id.startsWith('codex.')
          ? "github.run_attempt == '2'"
          : 'vars.ANOTHER_URL',
      ],
    ] as const) {
      const changed = original.replace(before, after);
      expect(changed === original).toBe(false);
      expect(
        checkExecutionWorkflow(profile, (file) =>
          file === path ? changed : read(file),
        ).length,
      ).toBeGreaterThan(0);
    }
    if (row.id === 'repository.change-pr.v1') {
      const moved = original
        .replace(timeout, 'timeout-minutes: 2')
        .replace(
          'verify-executor-image:\n',
          'verify-executor-image:\n    timeout-minutes: 45\n',
        );
      expect(
        checkExecutionWorkflow(profile, (file) =>
          file === path ? moved : read(file),
        ),
      ).toContain('execution job timeout');
    }
  });

  test(`P2-A07: ${row.id} detects isolated adapter, callback, audience and CLI drift`, () => {
    const profile = executionProfile(row.id);
    const office = row.id === 'codex.feishu-office.v1';
    const agent = row.id === 'codex.feishu-agent.v1';
    const analysis = row.id === 'repository.analyze.v1';
    const workflow = `.github/workflows/${row.workflow}`;
    const native =
      row.id === 'codex.feishu-native.v1' ||
      row.id === 'codex.feishu-native.v2';
    const runner = native
      ? '.github/scripts/feishu-native-runner.mjs'
      : office
        ? '.github/scripts/lark-office-runner.mjs'
        : agent
          ? '.github/scripts/feishu-agent-runner.mjs'
          : analysis
            ? '.github/scripts/repository-analysis-runner.mjs'
            : workflow;
    const cli = native
      ? '.github/scripts/feishu-native-model.mjs'
      : analysis
        ? '.github/scripts/repository-analysis-model.mjs'
        : agent || office
          ? '.github/scripts/feishu-codex-runtime.mjs'
          : runner;
    const edits = [
      {
        file: native ? runner : cli,
        from: row.sandbox,
        to: 'different-sandbox',
      },
      { file: runner, from: row.audience, to: 'wrong-audience' },
      {
        file: runner,
        from: analysis
          ? row.callback
          : row.id === 'repository.change-pr.v1'
            ? '/callback'
            : "'callback'",
        to: 'unbound',
      },
    ];
    if (native)
      edits.push(
        {
          file: runner,
          from: "'none'",
          to: "'host'",
        },
        { file: runner, from: row.callback, to: 'codex-feishu-result.v1' },
        { file: runner, from: '--read-only', to: '--privileged' },
        { file: runner, from: '65534:65534', to: '0:0' },
        { file: runner, from: 'no-new-privileges', to: 'unconfined' },
        { file: runner, from: "'ALL'", to: "'NET_RAW'" },
        { file: runner, from: ',readonly`', to: '`' },
        { file: runner, from: "'/work:rw", to: "'/data:rw" },
        { file: runner, from: "'/bridge'", to: "'/another'" },
        { file: cli, from: 'await requireModelContainer();', to: '' },
        { file: cli, from: "interfaces[0] !== 'lo'", to: 'false' },
        { file: cli, from: '/proc/self/mountinfo', to: '/tmp/mountinfo' },
        { file: cli, from: '/proc/self/status', to: '/tmp/status' },
        {
          file: cli,
          from: 'allow_login_shell = false',
          to: 'allow_login_shell = true',
        },
        {
          file: cli,
          from: '--dangerously-bypass-approvals-and-sandbox',
          to: '--dangerously-bypass-hook-trust',
        },
        {
          file: runner,
          from: '--no-env-file',
          to: '--dangerously-bypass-approvals-and-sandbox',
        },
        { file: runner, from: 'await isReadCommand', to: 'await allowAll' },
        { file: runner, from: 'search.page(command)', to: '1' },
        { file: runner, from: 'if (page === 0)', to: 'if (false)' },
        { file: runner, from: '      search,\n    );', to: '    );' },
        { file: runner, from: 'bootstrap.searchAcceptance', to: 'undefined' },
        {
          file: workflow,
          from: 'feishu-native-search-acceptance.mjs',
          to: 'missing.mjs',
        },
        {
          file: runner,
          from: "'feishu-native-model.mjs',",
          to: "'feishu-native-search-acceptance.mjs',",
        },
        { file: runner, from: "'read_finished'", to: "'untracked'" },
        { file: cli, from: '--ephemeral', to: '--keep-session' },
      );
    if (row.id === 'codex.feishu-native.v2') {
      const writer = '.github/scripts/feishu-native-write.mjs';
      edits.push(
        { file: writer, from: "'write_issue'", to: "'write_prepare'" },
        { file: writer, from: "'write_finished'", to: "'write_prepare'" },
        { file: writer, from: "'write_status'", to: "'write_abandon'" },
        { file: writer, from: "receipt.status !== 'accepted'", to: 'false' },
        {
          file: writer,
          from: 'resourceId: request.resourceId',
          to: 'resourceId: null',
        },
        { file: runner, from: '!write.permitsRead(command)', to: 'false' },
        { file: runner, from: 'task.nativeVersion === 2', to: 'true' },
        { file: runner, from: 'bootstrap.nativeVersion !== 2', to: 'false' },
      );
    }
    if (native || office || analysis || agent)
      edits.push({ file: workflow, from: runner, to: 'another.mjs' });
    if (agent)
      edits.push(
        { file: runner, from: 'cli_help', to: 'lark_cli' },
        { file: runner, from: row.callback, to: 'codex-feishu-result.v1' },
        { file: cli, from: 'shell_tool = false', to: 'shell_tool = true' },
      );
    if (analysis)
      edits.push({
        file: runner,
        from: "'--network', 'none'",
        to: "'--network', 'host'",
      });
    if (office)
      edits.push({
        file: runner,
        from: "const larkVersion = '1.0.98'",
        to: "const larkVersion = '0'",
      });
    for (const { file, from, to } of edits) {
      const original = read(file);
      const changed = original.replaceAll(from, to);
      expect(changed === original).toBe(false);
      expect(
        checkExecutionWorkflow(profile, (path) =>
          path === file ? changed : read(path),
        ).length,
      ).toBeGreaterThan(0);
    }
  });
}
