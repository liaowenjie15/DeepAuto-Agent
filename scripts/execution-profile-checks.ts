import { YAML } from 'bun';
import {
  codexFeishuAgentCapabilityId,
  codexFeishuNativeV2CapabilityId,
  isNativeCapability,
} from '../packages/contracts/src/codex-feishu';
import {
  larkOfficeCliVersion,
  larkOfficeSkillCount,
} from '../packages/contracts/src/codex-feishu-office';
import { codexSmokeRepository } from '../packages/contracts/src/codex-smoke';
import {
  type ExecutionProfile,
  expectedRunTitle,
} from '../packages/contracts/src/execution-profile';
import {
  agentRunner,
  feishuRuntime,
  inspectNativeWorkflow,
  nativeRunner,
} from './workflow-boundary';

type FileReader = (relativePath: string) => string;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid workflow structure');
  return value as Fields;
}

function keys(value: Fields, expected: string[]) {
  return (
    Object.keys(value).length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function permissionsMatch(value: unknown, expected: Fields) {
  const actual = fields(value);
  return (
    keys(actual, Object.keys(expected)) &&
    Object.entries(expected).every(
      ([key, permission]) => actual[key] === permission,
    )
  );
}

function executable(source: string) {
  return source
    .split('\n')
    .filter((line) => !/^\s*(?:#|\/\/)/.test(line))
    .join('\n');
}

const jobForCallback = {
  'codex-smoke-result.v1': 'smoke',
  'codex-feishu-result.v1': 'feishu-qa',
  'codex-feishu-agent-result.v1': 'feishu-agent',
  'codex-feishu-native-result.v1': 'feishu-native',
  'codex-feishu-native-result.v2': 'feishu-native-v2',
  'codex-feishu-office-result.v1': 'office',
  'repository-analysis-result.v1': 'analyze',
  'execution-result.v1': 'execute',
} satisfies Record<ExecutionProfile['policy']['callbackSchema'], string>;

const officeRunner = '.github/scripts/lark-office-runner.mjs';
const analysisRunner = '.github/scripts/repository-analysis-runner.mjs';
const analysisFailure = '.github/scripts/repository-analysis-failure.mjs';
const analysisModel = '.github/scripts/repository-analysis-model.mjs';
const analysisImage = '.github/scripts/repository-analysis-model.Dockerfile';

function checksForAdapter(
  profile: ExecutionProfile,
  job: Fields,
  steps: Fields[],
  read: FileReader,
): string[] {
  const { policy, audience, identity } = profile;
  const errors: string[] = [];
  const runs = steps.map((step) =>
    typeof step.run === 'string' ? executable(step.run) : '',
  );
  let cli = runs.join('\n');
  const office = identity === 'CODEX_FEISHU_OFFICE';
  const agent = profile.id === codexFeishuAgentCapabilityId;
  const native = isNativeCapability(profile.id);
  const v2 = profile.id === codexFeishuNativeV2CapabilityId;
  const analysis = identity === 'REPOSITORY_ANALYSIS';
  if (profile.repositorySource === 'fixed-codex') {
    const officeGuard =
      office || agent || native ? ' && github.sha == github.workflow_sha' : '';
    const guard = `github.repository == '${codexSmokeRepository}' && github.ref == 'refs/heads/${policy.workflowRef}' && github.run_attempt == '1'${officeGuard}`;
    if (job.if !== `\${{ ${guard} }}`) errors.push('fixed workflow guard');
    const step = steps.at(-1);
    const env = fields(step?.env);
    const variable =
      identity === 'smoke'
        ? 'DEEPAUTO_CODEX_SMOKE_GATEWAY_URL'
        : 'DEEPAUTO_CODEX_FEISHU_GATEWAY_URL';
    if (
      env.EXECUTION_ID !== '${{ inputs.execution_id }}' ||
      env[variable] !== `\${{ vars.${variable} }}`
    )
      errors.push('fixed execution inputs');
    cli = runs.at(-1) ?? '';
    if (native) {
      const runner = executable(read(nativeRunner));
      const setup = steps[1];
      if (
        policy.sandbox !== 'docker' ||
        steps.length !== 3 ||
        job['runs-on'] !== 'ubuntu-24.04' ||
        !keys(env, ['EXECUTION_ID', variable]) ||
        setup?.uses !==
          'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6' ||
        fields(setup.with)['bun-version'] !== '1.4.2' ||
        cli.trim() !== `bun --no-env-file ${nativeRunner}${v2 ? ' v2' : ''}` ||
        !runner
          .replace(/\s+/g, ' ')
          .includes(
            (v2 ? 'v2' : 'v1') +
              ": { audience: '" +
              audience +
              "', version: '" +
              policy.callbackSchema +
              "'",
          ) ||
        !runner.includes('version: callbackVersion,') ||
        !runner.includes(
          "const larkVersion = '" + larkOfficeCliVersion + "';",
        ) ||
        !runner.includes('const skillCount = ' + larkOfficeSkillCount + ';') ||
        !runner.includes('createGatewayPost(audience)') ||
        !runner.includes('await readDispatch()') ||
        !runner.includes("'native/claim'") ||
        !runner.includes("'native/responses'") ||
        !runner.includes("'bootstrap'") ||
        (runner.match(/post\(gateway, executionId, 'callback'/g) ?? [])
          .length !== 1 ||
        !runner.includes('task.deadline - Date.now()')
      )
        errors.push('native installation, execution identity or callback');
      return [...errors, ...inspectNativeWorkflow(read, v2)];
    }
    if (office || agent) {
      const adapter = agent ? agentRunner : officeRunner;
      const runtime = executable(read(feishuRuntime));
      if (
        cli.trim() !==
        (agent ? `bun --no-env-file ${adapter}` : `node ${adapter}`)
      )
        errors.push('Feishu runner path');
      cli = executable(read(adapter));
      if (
        !cli.includes("from './feishu-codex-runtime.mjs'") ||
        !cli.includes(`const audience = '${audience}';`) ||
        !cli.includes('createGatewayPost(audience)') ||
        !cli.includes('await readDispatch()') ||
        !cli.includes('await runCodex(') ||
        !cli.includes('await serveOfficeMcp(') ||
        !cli.includes('...codexConfig(') ||
        !runtime.includes("searchParams.set('audience', audience)") ||
        !runtime.includes('readCodexFinal(child.stdout)') ||
        !runtime.includes("stdio: ['pipe', 'pipe', 'ignore']") ||
        !runtime.includes("'shell_tool = false'") ||
        !runtime.includes("'unified_exec = false'") ||
        !runtime.includes('\'web_search = "disabled"\'') ||
        !runtime.includes("'request_max_retries = 0'") ||
        !runtime.includes("'stream_max_retries = 0'")
      )
        errors.push('Feishu MCP runtime');
      cli += `\n${runtime}`;
    }
    if (agent) {
      const setup = steps[1];
      if (
        steps.length !== 3 ||
        job['runs-on'] !== 'ubuntu-24.04' ||
        !keys(env, ['EXECUTION_ID', variable]) ||
        setup?.uses !==
          'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6' ||
        fields(setup.with)['bun-version'] !== '1.4.2' ||
        !runs[0]?.includes(
          '[[ "$(git rev-parse FETCH_HEAD)" == "$GITHUB_WORKFLOW_SHA" ]]',
        ) ||
        !runs[0].includes(
          `checkout -q "$GITHUB_WORKFLOW_SHA" -- ${agentRunner} ${feishuRuntime}`,
        ) ||
        policy.id !== codexFeishuAgentCapabilityId ||
        !cli.includes(
          'enabled_tools = [' +
            policy.tools.map((name) => JSON.stringify(name)).join(', ') +
            ']',
        ) ||
        !cli.includes("'/codex/proxy/v1/feishu-agent/tool'") ||
        !cli.includes("'@openai/codex@0.163.0'") ||
        !cli.includes("'--ignore-scripts'") ||
        !cli.includes('bootstrap.supplementVersion !== 1') ||
        !cli.includes('session.generation !== generation') ||
        !cli.includes('completedGeneration: 1') ||
        !cli.includes('deadline - performance.now()') ||
        !cli.includes(`version: '${policy.callbackSchema}'`) ||
        (cli.match(/post\(gateway, executionId, 'callback'/g) ?? []).length !==
          1 ||
        !/post\(gateway, executionId, 'callback', \{\s*version: '[^']+',\s*attemptId,\s*generation,\s*result,?\s*\}\)/.test(
          cli,
        ) ||
        /lark_cli|lark_batch|lark-office\/tool|DEEPAUTO_OFFICE_|--output-last-message/.test(
          cli,
        )
      )
        errors.push('Feishu Agent workflow, MCP scope or callback');
    } else if (office) {
      if (
        !cli.includes(`const larkVersion = '${larkOfficeCliVersion}';`) ||
        !cli.includes(`const skillCount = ${larkOfficeSkillCount};`) ||
        !cli.includes('/codex/proxy/v1/lark-office/tool') ||
        !cli.includes('bootstrap.expectsAnswer') ||
        !/post\(gateway, executionId, 'callback', \{\s*attemptId: bootstrap\.attemptId,\s*result,?\s*\}\)/.test(
          cli,
        ) ||
        !cli.includes("callback.executionStatus !== 'COMPLETED'")
      )
        errors.push('office callback or tool adapter');
    } else {
      if (
        !cli.includes(`searchParams.set('audience', '${audience}')`) ||
        (identity === 'smoke'
          ? !cli.includes(
              "post('callback', { attemptId: bootstrap.attemptId, result })",
            )
          : !cli.includes(
              "post('callback', { attemptId: bootstrap.attemptId, generation, result })",
            ) ||
            (cli.match(/\bpost\(\s*['"]callback['"]/g) ?? []).length !== 1 ||
            !cli.includes('bootstrap.supplementVersion === 1') ||
            !cli.includes('value.generation !== generation') ||
            !cli.includes(
              'attemptId: bootstrap.attemptId, completedGeneration: 1',
            ) ||
            !cli.includes('if (next.final !== true)') ||
            (cli.match(/await generate\(/g) ?? []).length !== 2 ||
            !cli.includes('answerText = await generate(next)') ||
            !cli.includes('deadline - performance.now()') ||
            !cli.includes('timeout: remaining')) ||
        !cli.includes("result = { status: 'COMPLETED', answerText }") ||
        cli.includes('/lark-office/tool') ||
        (identity === 'smoke'
          ? !cli.includes('answerText !== `42 | ${bootstrap.smokeReference}`')
          : !cli.includes('bootstrap.instruction.length > 1_000') ||
            !cli.includes('answerText.length > 3_500'))
      )
        errors.push('question callback or audience');
    }
    if (
      !cli.includes('event.inputs?.bootstrap_capability') ||
      !cli.includes('/github/actions/executions/${executionId}/${endpoint}') ||
      !cli.includes("'/codex/proxy/v1'") ||
      !cli.includes("'codex/session'") ||
      !cli.includes("'bootstrap'")
    )
      errors.push('question session boundary');
  } else {
    const env = fields(job.env);
    if (
      env.DEEPAUTO_GATEWAY_URL !== '${{ vars.DEEPAUTO_GATEWAY_URL }}' ||
      env[analysis ? 'DEEPAUTO_ANALYSIS_EXECUTION_ID' : 'EXECUTION_ID'] !==
        '${{ inputs.execution_id }}'
    )
      errors.push('remote execution inputs');
    if (analysis) {
      const bootstrap = steps.findIndex(
        (step) =>
          typeof step.run === 'string' &&
          step.run.includes(
            '/github/actions/analyses/${encodeURIComponent(process.env.DEEPAUTO_ANALYSIS_EXECUTION_ID)}/bootstrap',
          ),
      );
      const runner = executable(read(analysisRunner));
      const failure = executable(read(analysisFailure));
      const image = executable(read(analysisImage));
      if (
        bootstrap < 0 ||
        fields(steps[bootstrap]?.env).DEEPAUTO_BOOTSTRAP_CAPABILITY !==
          '${{ inputs.bootstrap_capability }}' ||
        !runs[bootstrap]?.includes(`&audience=${audience}`) ||
        !runs[bootstrap]?.includes('supplementVersion: 1') ||
        !runs.includes(`node ${analysisRunner}`) ||
        !runs.includes(`node ${analysisFailure}`) ||
        !runs.some((run) =>
          run.includes(
            `--file ${analysisImage} --tag deepauto-analysis-model:local`,
          ),
        ) ||
        !image.includes(
          'COPY repository-analysis-model.mjs /opt/deepauto/model.mjs',
        ) ||
        !image.includes('ENTRYPOINT ["node", "/opt/deepauto/model.mjs"]') ||
        !runner.includes("'--network', 'none', '--read-only'") ||
        !runner.includes('/codex/analysis-proxy/v1/responses') ||
        !runner.includes("post('supplements', { action: 'selection' })") ||
        !runner.includes("post('supplements', { action: 'after-first' })") ||
        !runner.includes('modelSession.generation !== round') ||
        !runner.includes('generation, repository,') ||
        !runner.includes('/github/actions/analyses/${executionId}/${path}') ||
        !runner.includes(
          `post('callback', { ...result, version: '${policy.callbackSchema}'`,
        ) ||
        !failure.includes('/github/actions/analyses/${execution}/callback') ||
        !failure.includes(`version: '${policy.callbackSchema}'`) ||
        ![runner, failure].every((source) =>
          source.includes(`&audience=${audience}`),
        )
      )
        errors.push('analysis runner or callback adapter');
      cli = executable(read(analysisModel));
    } else {
      const hooks = executable(
        read('.github/scripts/code-task-supplement.mjs'),
      );
      if (
        !hooks.includes(`searchParams.set('audience', '${audience}')`) ||
        !hooks.includes("'/code-supplements'") ||
        !hooks.includes('item.command !== trusted') ||
        !hooks.includes("item.trustStatus !== 'trusted'") ||
        !hooks.includes('active && !closed') ||
        !cli.includes('code-task-supplement.mjs" run') ||
        !cli.includes('codeSupplementVersion: 1') ||
        !cli.includes('endpoint=code-delivery') ||
        /--dangerously-bypass-|--add-dir|\.\.\.process\.env/.test(hooks)
      )
        errors.push('code supplement binding');
      const start = runs.find((run) =>
        run.includes('/github/actions/executions/${EXECUTION_ID}/bootstrap'),
      );
      const callback = runs.find((run) =>
        run.includes('/github/actions/executions/${EXECUTION_ID}/callback'),
      );
      if (
        env.DEEPAUTO_BOOTSTRAP_CAPABILITY !==
          '${{ inputs.bootstrap_capability }}' ||
        !start?.includes(`&audience=${audience}`) ||
        !callback?.includes(`&audience=${audience}`) ||
        !start.includes(
          '/github/actions/executions/${EXECUTION_ID}/codex/session',
        ) ||
        !callback.includes('const body = { attemptId, result, events }') ||
        !callback.includes('gh pr create')
      )
        errors.push('PR-only adapter or callback');
    }
  }
  const expectedSandbox =
    policy.sandbox === 'workspace-write'
      ? 'codex exec --ephemeral --sandbox workspace-write'
      : "'exec', '--ephemeral', '--sandbox', 'read-only'";
  if (
    !cli.replace(/\s+/g, ' ').includes(expectedSandbox) ||
    cli.match(/--sandbox\b/g)?.length !== 1 ||
    /--(?:add-dir|dangerously-bypass-approvals-and-sandbox)\b/.test(cli)
  )
    errors.push('CLI sandbox');
  return errors;
}

// The reader is passed by the offline verifier or an in-memory mutation fixture.
// Parse the YAML tree before looking at scripts so another job or a description
// cannot supply the required timeout, permissions or callback.
export function checkExecutionWorkflow(
  profile: ExecutionProfile,
  read: FileReader,
): string[] {
  const { policy } = profile;
  const errors: string[] = [];
  try {
    if (
      profile.id !== policy.id ||
      policy.workflowPath !== `.github/workflows/${policy.workflow}`
    )
      errors.push('workflow path');
    const workflow = fields(YAML.parse(read(policy.workflowPath)));
    if (
      workflow['run-name'] !==
      expectedRunTitle(profile.id, '${{ inputs.execution_id }}')
    )
      errors.push('execution run-name');
    const on = fields(workflow.on);
    const trigger = fields(on.workflow_dispatch);
    const inputs = fields(trigger.inputs);
    if (
      !keys(on, ['workflow_dispatch']) ||
      !keys(trigger, ['inputs']) ||
      !keys(inputs, ['execution_id', 'bootstrap_capability']) ||
      !Object.values(inputs).every((value) => {
        const input = fields(value);
        return (
          input.required === true &&
          input.type === 'string' &&
          Object.keys(input).every((key) =>
            ['description', 'type', 'required'].includes(key),
          )
        );
      })
    )
      errors.push('dispatch trigger or inputs');
    const jobs = fields(workflow.jobs);
    const name = jobForCallback[policy.callbackSchema];
    const job = fields(jobs[name]);
    const code = name === 'execute';
    if (
      !keys(jobs, code ? ['verify-executor-image', name] : [name]) ||
      (code &&
        (job.needs !== 'verify-executor-image' ||
          !permissionsMatch(
            fields(jobs['verify-executor-image']).permissions ?? {},
            {},
          )))
    )
      errors.push('unexpected workflow jobs or image job permissions');
    if (job['timeout-minutes'] !== policy.maximumDurationMinutes)
      errors.push('execution job timeout');
    const expectedPermissions = {
      'id-token': 'write',
      ...(code
        ? { contents: 'write', 'pull-requests': 'write', packages: 'read' }
        : name === 'analyze'
          ? { contents: 'read' }
          : {}),
    };
    if (
      !permissionsMatch(workflow.permissions, {}) ||
      !permissionsMatch(job.permissions, expectedPermissions)
    )
      errors.push('execution permissions');
    if (!Array.isArray(job.steps) || !job.steps.length)
      return [...errors, 'missing execution steps'];
    errors.push(...checksForAdapter(profile, job, job.steps.map(fields), read));
  } catch {
    errors.push('invalid workflow structure or missing adapter');
  }
  return errors;
}
