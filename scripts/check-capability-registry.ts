import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  registeredExecutionCapabilities,
  validateExecutionCapabilityRegistry,
} from '../packages/contracts/src/capability-registry';
import {
  codexFeishuAgentCapabilityId,
  codexFeishuNativeCapabilityId,
} from '../packages/contracts/src/codex-feishu';
import {
  codexFeishuOfficeCapabilityId,
  larkOfficeCliVersion,
  larkOfficeSkillCount,
} from '../packages/contracts/src/codex-feishu-office';
import { executionProfiles } from '../packages/contracts/src/execution-profile';
import { checkExecutionWorkflow } from './execution-profile-checks';
import { feishuRuntime, nativeModel } from './workflow-boundary';

const root = process.cwd();
const errors: string[] = [];
const capabilities = validateExecutionCapabilityRegistry(
  registeredExecutionCapabilities,
);
const packageScripts = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf8'),
) as { scripts?: Record<string, string> };

for (const profile of executionProfiles) {
  const { policy: capability } = profile;
  const workflowPath = join(root, capability.workflowPath);
  if (!existsSync(workflowPath)) {
    errors.push(
      `${capability.id}: missing workflow ${capability.workflowPath}`,
    );
    continue;
  }

  const workflow = readFileSync(workflowPath, 'utf8');
  for (const error of checkExecutionWorkflow(profile, (path) =>
    readFileSync(join(root, path), 'utf8'),
  ))
    errors.push(`${capability.id}: ${error}`);
  const analysisAdapter =
    capability.id === 'repository.analyze.v1'
      ? readFileSync(
          join(root, '.github/scripts/repository-analysis-model.mjs'),
          'utf8',
        )
      : '';
  const office = capability.id === codexFeishuOfficeCapabilityId;
  const agent = capability.id === codexFeishuAgentCapabilityId;
  const officeAdapterPath = '.github/scripts/lark-office-runner.mjs';
  const officeAdapter =
    office && existsSync(join(root, officeAdapterPath))
      ? readFileSync(join(root, officeAdapterPath), 'utf8')
      : '';
  if (
    office &&
    (!workflow.includes(officeAdapterPath) ||
      !officeAdapter.includes(
        `const larkVersion = '${larkOfficeCliVersion}'`,
      ) ||
      !officeAdapter.includes(`const skillCount = ${larkOfficeSkillCount}`) ||
      !officeAdapter.includes('assembleSkills('))
  ) {
    errors.push(
      `${capability.id}: workflow is missing the registered CLI and Skills adapter`,
    );
  }
  if (
    capability.id === codexFeishuNativeCapabilityId
      ? !/'exec',\s*'--ephemeral',\s*'--sandbox',\s*'workspace-write'/.test(
          readFileSync(join(root, nativeModel), 'utf8'),
        )
      : capability.id === 'repository.analyze.v1'
        ? !analysisAdapter.includes(
            "'exec', '--ephemeral', '--sandbox', 'read-only'",
          ) ||
          !workflow.includes('repository-analysis-runner.mjs') ||
          !readFileSync(
            join(root, '.github/scripts/repository-analysis-runner.mjs'),
            'utf8',
          ).includes("'--network', 'none', '--read-only'")
        : capability.id === 'codex.smoke.v1' ||
            capability.id === 'codex.feishu-qa.v1' ||
            office ||
            agent
          ? !/'exec',\s*'--ephemeral',\s*'--sandbox',\s*'read-only'/.test(
              office || agent
                ? readFileSync(join(root, feishuRuntime), 'utf8')
                : workflow,
            )
          : !workflow.includes(
              `codex exec --ephemeral --sandbox ${capability.sandbox}`,
            )
  ) {
    errors.push(`${capability.id}: workflow sandbox does not match registry`);
  }
  if (
    !capability.allowsAdditionalWritableDirectories &&
    /\bcodex\s+exec\b[^\n]*--add-dir\b/.test(workflow)
  ) {
    errors.push(
      `${capability.id}: workflow adds unregistered writable directories`,
    );
  }
  if (
    capability.writePolicy === 'pull-request-only' &&
    (!workflow.includes('pull-requests: write') ||
      !workflow.includes('contents: write'))
  ) {
    errors.push(`${capability.id}: workflow lacks PR-only write permissions`);
  }
  if (
    (capability.writePolicy === 'none' ||
      capability.writePolicy === 'gateway-feishu-office' ||
      capability.writePolicy === 'runner-feishu-receipt') &&
    /(?:contents|pull-requests|issues|checks):\s*write/.test(workflow)
  ) {
    errors.push(`${capability.id}: read-only workflow grants external writes`);
  }
  for (const target of capability.validationTargets) {
    if (!packageScripts.scripts?.[target]?.trim()) {
      errors.push(`${capability.id}: missing validation target ${target}`);
    }
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`[capability-registry] ${error}`);
  process.exitCode = 1;
} else {
  console.log(
    `[capability-registry] verified: ${capabilities.map(({ id }) => id).join(', ')}`,
  );
}
