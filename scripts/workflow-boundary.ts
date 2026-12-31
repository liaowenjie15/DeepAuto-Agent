import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// CI 在安装依赖之前执行本检查。涉及注册表的结构化核对在 verify:capabilities 中完成。
export const agentRunner = '.github/scripts/feishu-agent-runner.mjs';
export const feishuRuntime = '.github/scripts/feishu-codex-runtime.mjs';

export const nativeRunner = '.github/scripts/feishu-native-runner.mjs';
export const nativeModel = '.github/scripts/feishu-native-model.mjs';
export const nativeCli = '.github/scripts/feishu-native-cli.mjs';
export const nativeSend = '.github/scripts/feishu-native-send.mjs';
const nativeSearch = '.github/scripts/feishu-native-search-acceptance.mjs';
export const feishuTools = '.github/scripts/feishu-tools.mjs';
const nativeWorkflow = '.github/workflows/deepauto-feishu-native.yml';
const nativeV2Workflow = '.github/workflows/deepauto-feishu-native-v2.yml';
const nativeWrite = '.github/scripts/feishu-native-write.mjs';
const nativeRules = 'packages/contracts/src/native-write-rules.ts';

const EXECUTION_WORKFLOW_PATH = '.github/workflows/deepauto-execute.yml';
const CODE_TASK_SUPPLEMENT_PATH = '.github/scripts/code-task-supplement.mjs';
const CODEX_SMOKE_WORKFLOW_PATH = '.github/workflows/codex.yml';
const CODEX_FEISHU_WORKFLOW_PATH =
  '.github/workflows/deepauto-feishu-codex.yml';

const CODEX_OFFICE_WORKFLOW_PATH =
  '.github/workflows/deepauto-feishu-office.yml';
const CODEX_OFFICE_RUNNER_PATH = '.github/scripts/lark-office-runner.mjs';

const FORBIDDEN_PATTERNS = [
  {
    message: 'must not reference GitHub Secrets directly',
    pattern: /\bsecrets\./i,
  },
  {
    message: 'must not include a direct database or Redis connection',
    pattern:
      /\b(?:DATABASE_URL|POSTGRES(?:QL)?(?:_|:)|MYSQL(?:_|:)|MONGODB(?:_|:)|REDIS_URL|redis:\/\/)/i,
  },
  {
    message: 'must not include a long-lived user or provider credential',
    pattern:
      /\b(?:FEISHU|LARK|OPENAI|ANTHROPIC|SLACK)_(?:USER_)?(?:ACCESS_)?(?:TOKEN|KEY)\b/i,
  },
  {
    message: 'must not merge pull requests or change repository settings',
    pattern:
      /\bgh\s+(?:pr\s+merge|repo\s+(?:edit|archive|delete))\b|\bgh\s+api\b[^\n]*\/merges\b/i,
  },
  {
    message: 'must not deploy production infrastructure',
    pattern:
      /\b(?:kubectl|helm|terraform)\s+(?:apply|upgrade)\b|\bvercel\b[^\n]*--prod\b|\b(?:bun|npm|pnpm|yarn)\s+run\s+(?:deploy|release)\b/i,
  },
  {
    message: 'must not bypass the Codex sandbox or add writable directories',
    pattern:
      /\bcodex\s+exec\b[^\n]*(?:--dangerously-bypass-(?:approvals-and-sandbox|hook-trust)|--approve-for-me|--add-dir\b)/i,
  },
] as const;

function hasRequiredExecutionInput(workflow: string): boolean {
  return /^ {2}workflow_dispatch:\n(?:^ {4}.*\n)*?^ {4}inputs:\n(?:^ {6}.*\n)*?^ {6}execution_id:\n(?:^ {8}.*\n)*?^ {8}required: true$/m.test(
    workflow,
  );
}

function hasExecutionBoundRunName(workflow: string): boolean {
  return /^run-name: DeepAuto execution \$\{\{\s*inputs\.execution_id\s*}}$/m.test(
    workflow,
  );
}

function hasPromptLayerArtifact(workflow: string): boolean {
  return /append_event\s+"\$attempt_id"\s+artifact\s+"\$\(printf\s+'prompt_layers\\t%s'/.test(
    workflow,
  );
}

function hasRestrictedCodexExecution(workflow: string): boolean {
  return (
    workflow.includes('codex exec --ephemeral --sandbox workspace-write') &&
    workflow.includes('CODEX_HOME="$codex_home"') &&
    !workflow.includes('--ignore-user-config') &&
    workflow.includes('--json --cd "$GITHUB_WORKSPACE"')
  );
}

function hasPinnedExecutorImage(workflow: string): boolean {
  return (
    /verify-executor-image:[\s\S]*?\[\[\s*"\$IMAGE"\s*=~\s*\^ghcr\\\.io\/liaowenjie15\/deepauto-executor@sha256:\[a-f0-9\]\{64}\$/.test(
      workflow,
    ) &&
    /container:\n\s+image:\s*\$\{\{\s*needs\.verify-executor-image\.outputs\.image\s*}}/.test(
      workflow,
    ) &&
    !/\bnpm\s+install\s+--global\s+@openai\/codex\b/.test(workflow)
  );
}

export function inspectNativeWorkflow(
  read: (path: string) => string,
  v2 = false,
) {
  const workflow = read(v2 ? nativeV2Workflow : nativeWorkflow);
  const writes = read(nativeWrite);
  const runner = read(nativeRunner);
  const model = read(nativeModel);
  const cli = read(nativeCli);
  const sender = read(nativeSend);
  const search = read(nativeSearch);
  const runtime = read(feishuRuntime);
  const tools = read(feishuTools);
  const source = [
    workflow,
    runner,
    model,
    cli,
    sender,
    search,
    writes,
    read(nativeRules),
    runtime,
    tools,
  ].join('\n');
  const readGate = runner.indexOf(
    'if (!(await isReadCommand(executable, command.command)))',
  );
  const acceptance = runner.indexOf(
    'const page = search ? search.page(command) : null;',
  );
  const rejected = runner.indexOf('if (page === 0) return unavailable();');
  const identity = runner.search(/await claim\(\s*command\.identity,/);
  const executeRead = runner.indexOf('await read(command, auth)');
  const audit = runner.indexOf("await claim('read_finished'");
  const output = runner.indexOf(
    'return Response.json({ ok: result.ok, text: result.text })',
  );
  // 仅模型容器内这一处固定启动参数可将隔离交给 Docker，其他脚本和工作流仍禁止使用。
  const launch = model.indexOf('const child = spawn(');
  const guard = model.indexOf('await requireModelContainer();');
  const modelArgs = model.slice(launch).replace(/\s+/g, ' ');
  const errors: string[] = [];
  for (const { message, pattern } of FORBIDDEN_PATTERNS)
    if (pattern.test(source)) errors.push(message);
  if (
    !hasRequiredExecutionInput(workflow) ||
    !/^permissions: \{\}$/m.test(workflow) ||
    !workflow.includes('id-token: write') ||
    /^\s*(?!id-token:)[a-z-]+:\s*(?:read|write)\s*$/m.test(workflow) ||
    !workflow.includes('github.sha == github.workflow_sha') ||
    !workflow.includes("github.ref == 'refs/heads/main'") ||
    !workflow.includes("github.run_attempt == '1'") ||
    !workflow.includes('timeout-minutes: 90') ||
    !workflow.includes(
      '[[ "$(git rev-parse FETCH_HEAD)" == "$GITHUB_WORKFLOW_SHA" ]]',
    ) ||
    !workflow.includes(
      'checkout -q "$GITHUB_WORKFLOW_SHA" -- ' +
        [
          nativeRunner,
          feishuRuntime,
          feishuTools,
          nativeModel,
          nativeCli,
          nativeSend,
          nativeSearch,
          nativeWrite,
          nativeRules,
          "'.agents/skills/lark-*'",
        ].join(' '),
    ) ||
    !workflow.includes('run: bun --no-env-file ' + nativeRunner) ||
    /upload-artifact|actions\/cache|GITHUB_STEP_SUMMARY|--output-last-message|--add-dir|--privileged|--cap-add|--device|--net(?:work)?=|--pid\b|--ipc|--userns|--volumes-from|docker\.sock|unconfined|\.\.\.process\.env|\$\{\{\s*inputs\.bootstrap_capability/.test(
      source,
    )
  )
    errors.push('native workflow scope');
  if (
    !/spawn\(\s*'docker',\s*\[\s*'run',\s*'--rm',\s*'--pull=never'/.test(
      runner,
    ) ||
    !/'--network',\s*'none',\s*'--tmpfs',\s*'\/work:rw,nosuid,nodev,size=128m,mode=1777'/.test(
      runner,
    ) ||
    runner.match(/'--network'/g)?.length !== 1 ||
    !runner.includes("'--read-only'") ||
    !/'--log-driver',\s*'none'/.test(runner) ||
    !/'--user',\s*'65534:65534',\s*'--cap-drop',\s*'ALL',\s*'--security-opt',\s*'no-new-privileges'/.test(
      runner,
    ) ||
    !runner.includes("'/tmp:rw,nosuid,nodev,size=128m,mode=1777'") ||
    !/type=bind,src=\$\{src\},dst=\$\{dst\},readonly`/.test(runner) ||
    !runner.includes("...mount(bin, '/opt/bin')") ||
    !runner.includes("...mount(skills, '/work/.agents/skills')") ||
    !runner.includes("...mount(dir, '/bridge')") ||
    !runner.includes("['/opt/bin/feishu-native-model.mjs']") ||
    !runner.includes('oven/bun@sha256:') ||
    !runner.includes('await assembleSkills(') ||
    !runner.includes('await installLark(') ||
    !tools.includes("hash.digest('hex') !== larkArchiveHash") ||
    !runner.includes("'@openai/codex@0.163.0'") ||
    !runner.includes("'--ignore-scripts'") ||
    source.match(/--dangerously-bypass-/g)?.length !== 1 ||
    guard < 0 ||
    guard >= launch ||
    !modelArgs.startsWith(
      "const child = spawn( '/opt/bin/codex', [ 'exec', '--ephemeral', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', '--json', '-', ],",
    ) ||
    !model.includes("interfaces[0] !== 'lo'") ||
    !model.includes("'/proc/self/mountinfo'") ||
    !model.includes("'/proc/self/status'") ||
    !model.includes("'allow_login_shell = false'") ||
    !runtime.includes("'shell_tool = true'") ||
    !runtime.includes("'unified_exec = true'") ||
    !runtime.includes("'shell_tool = false'") ||
    !runtime.includes("'unified_exec = false'") ||
    !model.includes('readCodexFinal(child.stdout)') ||
    /LARKSUITE_CLI_(?:USER|TENANT)_ACCESS_TOKEN|ACTIONS_ID_TOKEN|\.accessToken/.test(
      model,
    ) ||
    /read_skill|cli_help|lark_cli|lark_batch|serveOfficeMcp|mcp_servers/.test(
      [model, runner, cli, sender, search].join('\n'),
    ) ||
    !runner.includes(
      'nativeSearchAcceptance(bootstrap.searchAcceptance, task)',
    ) ||
    !/await serveNativeBridge\([^;]+,\s*search,\s*\);/.test(runner) ||
    !runner.includes(
      'page === null ? undefined : { searchAcceptancePage: page }',
    ) ||
    /searchAcceptance|feishu-native-search-acceptance/.test(
      [
        model,
        cli,
        runtime,
        runner.slice(
          runner.indexOf('async function install('),
          runner.indexOf('async function isolated('),
        ),
      ].join('\n'),
    ) ||
    !cli.includes('LARKSUITE_CLI_STRICT_MODE') ||
    !cli.includes('LARKSUITE_CLI_USER_ACCESS_TOKEN') ||
    !cli.includes('LARKSUITE_CLI_TENANT_ACCESS_TOKEN') ||
    !cli.includes('^Risk: read') ||
    !(
      readGate >= 0 &&
      readGate < acceptance &&
      acceptance < rejected &&
      rejected < identity &&
      identity < executeRead &&
      executeRead < audit &&
      audit < output
    ) ||
    !runner.includes("await claim('delivery')") ||
    !sender.includes("'--reply-in-thread'") ||
    !sender.includes("'--idempotency-key'") ||
    !sender.includes("'patch'")
  )
    errors.push('native identity, sandbox or delivery');
  if (v2) {
    const prepare = writes.indexOf("await claim('write_prepare'");
    const issue = writes.indexOf("await claim('write_issue'");
    const execute = writes.search(/await execute\(\s*\{/);
    const receipt = writes.indexOf("await claim('write_finished'");
    const accepted = writes.indexOf("receipt.status !== 'accepted'");
    const release = writes.indexOf('return { ok: true, text: result.text }');
    if (
      !/task\.nativeVersion === 2 && !search/.test(runner) ||
      !runner.includes('bootstrap.nativeVersion !== 2') ||
      !runner.includes('await write(args, occurrence)') ||
      !cli.includes('await freezeInput(args)') ||
      !cli.includes('constants.O_NOFOLLOW') ||
      !cli.includes('localCommand(args)') ||
      !writes.includes('writeRequest(args, occurrence)') ||
      !writes.includes("claim('write_status'") ||
      !writes.includes('officialRisk') ||
      !writes.includes("auth.status !== 'issued'") ||
      !runner.includes('!write.permitsRead(command)') ||
      !writes.includes('resourceId: request.resourceId') ||
      !(
        prepare >= 0 &&
        prepare < issue &&
        issue < execute &&
        execute < receipt &&
        receipt < accepted &&
        accepted < release
      )
    )
      errors.push('native v2 scope, approval or write receipt');
  }
  return errors;
}

export function inspectWorkflowBoundary(root: string): string[] {
  const workflowPath = join(root, EXECUTION_WORKFLOW_PATH);
  if (!existsSync(workflowPath)) {
    return [`${EXECUTION_WORKFLOW_PATH}: missing execution workflow`];
  }

  const workflow = readFileSync(workflowPath, 'utf8');
  const errors: string[] = [];

  if (!hasRequiredExecutionInput(workflow)) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: requires a workflow_dispatch execution_id input`,
    );
  }
  if (!hasExecutionBoundRunName(workflow)) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: must name runs from the workflow_dispatch execution_id input`,
    );
  }
  if (!existsSync(join(root, 'AGENTS.md'))) {
    errors.push('AGENTS.md: missing global DeepAuto prompt layer');
  }
  if (!existsSync(join(root, '.deepauto', 'prompt-layers.json'))) {
    errors.push('.deepauto/prompt-layers.json: missing prompt layer manifest');
  }
  if (!hasPromptLayerArtifact(workflow)) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: must record the prompt_layers artifact`,
    );
  }
  if (!hasRestrictedCodexExecution(workflow)) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: must run Codex with the generated provider configuration, workspace-write sandbox, and an ephemeral session`,
    );
  }
  const hookPath = join(root, CODE_TASK_SUPPLEMENT_PATH);
  const hooks = existsSync(hookPath) ? readFileSync(hookPath, 'utf8') : '';
  if (
    !workflow.includes(
      'code-task-supplement.mjs" run "$DEEPAUTO_STATE_DIR" "$CODE_DELIVERY"',
    ) ||
    !workflow.includes(
      'sha256sum authorized-target.json comment-pull-target.mjs code-task-supplement.mjs',
    ) ||
    !hooks.includes('spawn(command, args, {') ||
    !hooks.includes('item.sourcePath !== config') ||
    !hooks.includes("item.trustStatus !== 'trusted'") ||
    !hooks.includes('trust_level = "untrusted"') ||
    !hooks.includes('active && !closed') ||
    /--(?:add-dir|dangerously-bypass-)|\.\.\.process\.env/.test(hooks)
  )
    errors.push(
      `${CODE_TASK_SUPPLEMENT_PATH}: requires trusted, isolated code task hooks`,
    );
  const guard = workflow.indexOf('elif [[ "$validation_ok" != \'true\' ]]');
  const diff = workflow.indexOf('[[ "$checked_diff" != "$committed_diff" ]]');
  const authorization = workflow.indexOf('! authorize_delivery');
  if (
    guard < 0 ||
    !workflow.includes(`CHECKS_OUTCOME: \${{ steps.checks.outcome }}`) ||
    !workflow.includes(`CHECKS_DIGEST: \${{ steps.checks.outputs.digest }}`) ||
    !workflow.includes(`"$CHECKS_OUTCOME" == 'success'`) ||
    !workflow.includes('"$CHECKS_DIGEST" == "$(sha256sum') ||
    !(guard < diff && diff < authorization) ||
    ![
      'comment-pull-target.mjs" deliver',
      'push "https://github.com/$GITHUB_REPOSITORY.git" "$commit_sha:refs/heads/',
    ].every((step) => workflow.indexOf(step) > authorization)
  )
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: both PR paths require successful postflight before delivery`,
    );
  if (!hasPinnedExecutorImage(workflow)) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: must use the configured immutable executor image without dynamically installing Codex`,
    );
  }
  if (!/EXECUTION_ID:\s*\$\{\{\s*inputs\.execution_id\s*}}/.test(workflow)) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: must pass execution_id to the runner as EXECUTION_ID`,
    );
  }
  if (
    !/ACTIONS_ID_TOKEN_REQUEST_TOKEN/.test(workflow) ||
    !/ACTIONS_ID_TOKEN_REQUEST_URL/.test(workflow)
  ) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: must authenticate Gateway calls with GitHub OIDC`,
    );
  }
  if (
    !/github\/actions\/executions\/\$\{EXECUTION_ID}\/bootstrap/.test(
      workflow,
    ) ||
    !/github\/actions\/executions\/\$\{EXECUTION_ID}\/callback/.test(workflow)
  ) {
    errors.push(
      `${EXECUTION_WORKFLOW_PATH}: must bootstrap and callback through the execution-bound Gateway endpoints`,
    );
  }

  for (const { message, pattern } of FORBIDDEN_PATTERNS) {
    if (pattern.test(workflow)) {
      errors.push(`${EXECUTION_WORKFLOW_PATH}: ${message}`);
    }
  }

  const smokePath = join(root, CODEX_SMOKE_WORKFLOW_PATH);
  if (existsSync(smokePath)) {
    const smoke = readFileSync(smokePath, 'utf8');
    const trigger = /^on:\s*\n([\s\S]*?)(?=^\S)/m.exec(smoke)?.[1] ?? '';
    const events = Array.from(
      trigger.matchAll(/^ {2}(\w+):/gm),
      (match) => match[1],
    );
    if (
      events.length !== 1 ||
      events[0] !== 'workflow_dispatch' ||
      !hasRequiredExecutionInput(smoke) ||
      !/^run-name: DeepAuto Codex smoke \$\{\{\s*inputs\.execution_id\s*}}$/m.test(
        smoke,
      )
    ) {
      errors.push(
        `${CODEX_SMOKE_WORKFLOW_PATH}: requires an execution-bound dispatch-only trigger`,
      );
    }
    if (
      !smoke.includes('runs-on: ubuntu-24.04') ||
      !smoke.includes('id-token: write') ||
      !smoke.includes('ACTIONS_ID_TOKEN_REQUEST_TOKEN') ||
      !smoke.includes('ACTIONS_ID_TOKEN_REQUEST_URL') ||
      !smoke.includes('GITHUB_EVENT_PATH') ||
      /\$\{\{\s*inputs\.bootstrap_capability\s*}}/.test(smoke) ||
      !smoke.includes("'@openai/codex@0.163.0'") ||
      !smoke.includes("'exec', '--ephemeral', '--sandbox', 'read-only'") ||
      !smoke.includes("'--output-last-message'") ||
      /^\s*(?!id-token:)[a-z-]+:\s*write\s*$/m.test(smoke) ||
      /(?:actions\/checkout|--add-dir|--dangerously-bypass-)/.test(smoke)
    ) {
      errors.push(
        `${CODEX_SMOKE_WORKFLOW_PATH}: requires the pinned, read-only Codex CLI and OIDC-only write permission`,
      );
    }
    for (const { message, pattern } of FORBIDDEN_PATTERNS) {
      if (pattern.test(smoke)) {
        errors.push(`${CODEX_SMOKE_WORKFLOW_PATH}: ${message}`);
      }
    }
  }

  const feishuPath = join(root, CODEX_FEISHU_WORKFLOW_PATH);
  if (existsSync(feishuPath)) {
    const feishu = readFileSync(feishuPath, 'utf8');
    const trigger = /^on:\s*\n([\s\S]*?)(?=^\S)/m.exec(feishu)?.[1] ?? '';
    const events = [...trigger.matchAll(/^ {2}(\w+):/gm)].map(
      (match) => match[1],
    );
    const inputs = [...trigger.matchAll(/^ {6}(\w+):/gm)].map(
      (match) => match[1],
    );
    if (
      events.join(',') !== 'workflow_dispatch' ||
      inputs.sort().join(',') !== 'bootstrap_capability,execution_id' ||
      !hasRequiredExecutionInput(feishu) ||
      !/^ {6}bootstrap_capability:\n(?:^ {8}.*\n)*?^ {8}required: true$/m.test(
        feishu,
      ) ||
      !/^run-name: DeepAuto Feishu Codex \$\{\{\s*inputs\.execution_id\s*}}$/m.test(
        feishu,
      )
    ) {
      errors.push(
        `${CODEX_FEISHU_WORKFLOW_PATH}: requires execution-bound dispatch with only a bootstrap capability`,
      );
    }
    if (
      !/^permissions: \{\}$/m.test(feishu) ||
      !feishu.includes('id-token: write') ||
      /^\s*(?!id-token:)[a-z-]+:\s*(?:read|write)\s*$/m.test(feishu) ||
      !feishu.includes('deepauto-codex-feishu-v1') ||
      !feishu.includes('ACTIONS_ID_TOKEN_REQUEST_TOKEN') ||
      !feishu.includes('ACTIONS_ID_TOKEN_REQUEST_URL') ||
      !feishu.includes('GITHUB_EVENT_PATH') ||
      /\$\{\{\s*inputs\.bootstrap_capability\s*}}/.test(feishu) ||
      !feishu.includes(
        "post('bootstrap', { capability, supplementVersion: 1 })",
      ) ||
      !feishu.includes("post('codex/session')") ||
      !feishu.includes("post('codex/session', {") ||
      !feishu.includes('completedGeneration: 1') ||
      (feishu.match(/\bpost\(\s*['"]callback['"]/g) ?? []).length !== 1 ||
      !feishu.includes("'@openai/codex@0.163.0'") ||
      !feishu.includes("'exec', '--ephemeral', '--sandbox', 'read-only'") ||
      !feishu.includes("stdio: ['pipe', 'ignore', 'ignore']") ||
      /(?:\buses:|upload-artifact|GITHUB_STEP_SUMMARY|--add-dir|--dangerously-bypass-)/.test(
        feishu,
      )
    ) {
      errors.push(
        `${CODEX_FEISHU_WORKFLOW_PATH}: requires OIDC-only permissions and a pinned, ephemeral, read-only Codex CLI without external publication`,
      );
    }
    for (const { message, pattern } of FORBIDDEN_PATTERNS) {
      if (pattern.test(feishu))
        errors.push(`${CODEX_FEISHU_WORKFLOW_PATH}: ${message}`);
    }
  }

  const runtimePath = join(root, feishuRuntime);
  const runtime = existsSync(runtimePath)
    ? readFileSync(runtimePath, 'utf8')
    : '';
  const agentPath = '.github/workflows/deepauto-feishu-agent.yml';
  if (existsSync(join(root, agentPath))) {
    const read = (path: string) => readFileSync(join(root, path), 'utf8');
    const workflow = read(agentPath);
    const runner = existsSync(join(root, agentRunner)) ? read(agentRunner) : '';
    const source = [workflow, runner, runtime].join('\n');
    if (
      !hasRequiredExecutionInput(workflow) ||
      !/^permissions: \{\}$/m.test(workflow) ||
      !workflow.includes('id-token: write') ||
      /^\s*(?!id-token:)[a-z-]+:\s*(?:read|write)\s*$/m.test(workflow) ||
      !workflow.includes('github.sha == github.workflow_sha') ||
      !workflow.includes("github.ref == 'refs/heads/main'") ||
      !workflow.includes("github.run_attempt == '1'") ||
      !workflow.includes(`run: bun --no-env-file ${agentRunner}`) ||
      !runner.includes('deepauto-codex-feishu-agent-v1') ||
      !runner.includes('enabled_tools = ["read_skill", "cli_help"]') ||
      !runner.includes('/codex/proxy/v1/feishu-agent/tool') ||
      !/'exec',\s*'--ephemeral',\s*'--sandbox',\s*'read-only'/.test(runtime) ||
      /lark_cli|lark_batch|lark-office\/tool|\.\.\.process\.env/.test(source)
    )
      errors.push(`${agentPath}: expected an isolated reference-only Agent`);
    if (
      /upload-artifact|GITHUB_STEP_SUMMARY|--add-dir|--dangerously-bypass-|LARKSUITE_CLI_USER_ACCESS_TOKEN|\$\{\{\s*inputs\.bootstrap_capability\s*}}/.test(
        source,
      )
    )
      errors.push(`${agentPath}: unexpected credential or publication path`);
    for (const { message, pattern } of FORBIDDEN_PATTERNS) {
      if (pattern.test(source)) errors.push(`${agentPath}: ${message}`);
    }
  }
  for (const file of [nativeWorkflow, nativeV2Workflow]) {
    if (!existsSync(join(root, file))) continue;
    try {
      for (const error of inspectNativeWorkflow(
        (path) => readFileSync(join(root, path), 'utf8'),
        file === nativeV2Workflow,
      ))
        errors.push(`${file}: ${error}`);
    } catch {
      errors.push(`${file}: missing native runner`);
    }
  }
  const officePath = join(root, CODEX_OFFICE_WORKFLOW_PATH);
  if (existsSync(officePath)) {
    const office = readFileSync(officePath, 'utf8');
    const runnerPath = join(root, CODEX_OFFICE_RUNNER_PATH);
    const runner = existsSync(runnerPath)
      ? `${readFileSync(runnerPath, 'utf8')}\n${runtime}`
      : '';
    const trigger = /^on:\s*\n([\s\S]*?)(?=^\S)/m.exec(office)?.[1] ?? '';
    const events = [...trigger.matchAll(/^ {2}(\w+):/gm)].map(
      (match) => match[1],
    );
    const inputs = [...trigger.matchAll(/^ {6}(\w+):/gm)].map(
      (match) => match[1],
    );
    if (
      events.join(',') !== 'workflow_dispatch' ||
      inputs.sort().join(',') !== 'bootstrap_capability,execution_id' ||
      !hasRequiredExecutionInput(office) ||
      !/^ {6}bootstrap_capability:\n(?:^ {8}.*\n)*?^ {8}required: true$/m.test(
        office,
      ) ||
      !/^run-name: DeepAuto Feishu Office \$\{\{\s*inputs\.execution_id\s*}}$/m.test(
        office,
      ) ||
      !office.includes('github.sha == github.workflow_sha') ||
      !office.includes("github.ref == 'refs/heads/main'") ||
      !office.includes("github.run_attempt == '1'") ||
      !office.includes('checkout -q --detach "$GITHUB_WORKFLOW_SHA"')
    ) {
      errors.push(
        `${CODEX_OFFICE_WORKFLOW_PATH}: expected execution-bound dispatch from the main workflow commit`,
      );
    }
    if (
      !/^permissions: \{\}$/m.test(office) ||
      !office.includes('id-token: write') ||
      /^\s*(?!id-token:)[a-z-]+:\s*(?:read|write)\s*$/m.test(office) ||
      !office.includes(`run: node ${CODEX_OFFICE_RUNNER_PATH}`) ||
      /\$\{\{\s*inputs\.bootstrap_capability\s*}}/.test(office) ||
      !runner.includes('deepauto-codex-feishu-office-v1') ||
      !runner.includes('ACTIONS_ID_TOKEN_REQUEST_TOKEN') ||
      !runner.includes('ACTIONS_ID_TOKEN_REQUEST_URL') ||
      !runner.includes('GITHUB_EVENT_PATH') ||
      !runner.includes("'@openai/codex@0.163.0'") ||
      !/'exec',\s*'--ephemeral',\s*'--sandbox',\s*'read-only'/.test(runner) ||
      !runner.includes("stdio: ['pipe', 'pipe', 'ignore']") ||
      !runner.includes("'--json'") ||
      !runner.includes('readCodexFinal(child.stdout)') ||
      !runner.includes(
        'enabled_tools = ["read_skill", "cli_help", "lark_cli"]',
      ) ||
      !runner.includes('default_tools_approval_mode = "approve"') ||
      !/\[mcp_servers\.office\.tools\.lark_cli\]',\s*'output_token_limit = 32768'/.test(
        runner,
      ) ||
      !runner.includes("'/codex/proxy/v1/lark-office/tool'") ||
      /(?:\buses:|upload-artifact|GITHUB_STEP_SUMMARY|--output-last-message|--add-dir|--dangerously-bypass-|LARKSUITE_CLI_USER_ACCESS_TOKEN)/.test(
        office + runner,
      )
    ) {
      errors.push(
        `${CODEX_OFFICE_WORKFLOW_PATH}: expected OIDC-only, ephemeral Codex with Gateway-controlled office tools`,
      );
    }
    for (const { message, pattern } of FORBIDDEN_PATTERNS) {
      if (pattern.test(office) || pattern.test(runner))
        errors.push(`${CODEX_OFFICE_WORKFLOW_PATH}: ${message}`);
    }
  }

  return errors;
}
