import { isDeepStrictEqual } from 'node:util';
import {
  codeTaskCheckSchema,
  codeTaskTestAssessmentSchema,
  executionTestSummarySchema,
} from '@deepauto/contracts';
import {
  findFeedbackRun,
  type LarkFeedbackScope,
  type PrismaClient,
} from '@deepauto/db';
import {
  type createGitHubAppRunJobsReader,
  type GitHubRepositoryPermissionReader,
  type GitHubWorkflowJob,
  hasGitHubCodePermission,
} from '@deepauto/github';
import type {
  ExecutorExecutionState,
  GitHubActionsReviewExecutor,
} from '@deepauto/runner-manager';
import { z } from 'zod';
import type { ExecutionRouter } from './execution-router';

export type FeedbackRunReaders = {
  forExecution: ExecutionRouter['forFeedbackRun'];
  review: GitHubActionsReviewExecutor['getBoundStatus'];
  jobs: ReturnType<typeof createGitHubAppRunJobsReader>;
};

type RunConfig = LarkFeedbackScope & {
  repository: string;
  repositoryId: string;
  permissions: GitHubRepositoryPermissionReader;
  runs: FeedbackRunReaders;
};
type Source = { id: string; invocationId: string };
type BoundRun = NonNullable<Awaited<ReturnType<typeof findFeedbackRun>>>;
export const feedbackRunReference = z.strictObject({
  kind: z.enum(['code', 'analysis', 'review']),
  executionId: z.string().min(1),
  repositoryId: z.string().min(1),
  runId: z.number().int().positive(),
  runAttempt: z.number().int().positive(),
  bindingId: z.string().min(1),
  bindingVersion: z.number().int().positive(),
});
export type FeedbackRunReference = z.infer<typeof feedbackRunReference>;

type RunLink = {
  repository: string;
  runId: number;
  runAttempt?: number;
  jobId?: number;
  step?: number;
};

const webLink = /https?:\/\/[^\s<>"'\x60，。！？；、（）【】《》()[\]]+/giu;

export function parseFeedbackRunLink(text: string) {
  let link: RunLink | undefined;
  for (const [raw] of text.matchAll(webLink)) {
    const value = raw.replace(/[.,;!?]+$/u, '');
    if (!/^https?:\/\/[^?#]*\/actions\/runs(?:[/?#]|$)/iu.test(value)) continue;
    // 只识别完整的 GitHub 页面路径，不把参数、重定向或规范化后的相对路径当作目标。
    const match =
      /^https:\/\/github\.com\/([\w-]+\/(?!\.{1,2}\/)[\w.-]+)\/actions\/runs\/([1-9]\d*)(?:\/(?:attempts\/([1-9]\d*)|job\/([1-9]\d*)))?\/?(?:\?[^#]*)?(?:#step:([1-9]\d*)(?::\d+)?)?$/iu.exec(
        value,
      );
    if (
      !match?.[1] ||
      (match[5] && !match[4]) ||
      match
        .slice(2)
        .some(
          (part) => part !== undefined && !Number.isSafeInteger(Number(part)),
        )
    )
      return 'invalid';
    const repository = match[1].toLowerCase();
    const runId = Number(match[2]);
    const runAttempt = match[3] ? Number(match[3]) : undefined;
    const jobId = match[4] ? Number(match[4]) : undefined;
    const step = match[5] ? Number(match[5]) : undefined;
    if (
      link &&
      (link.repository !== repository ||
        link.runId !== runId ||
        (runAttempt && link.runAttempt && link.runAttempt !== runAttempt) ||
        (jobId && link.jobId && link.jobId !== jobId) ||
        (step && link.step && link.step !== step))
    )
      return 'ambiguous';
    // 富文本的显示文本和 href 可能同时指向同一轮运行。
    link = {
      repository,
      runId,
      runAttempt: runAttempt ?? link?.runAttempt,
      jobId: jobId ?? link?.jobId,
      step: step ?? link?.step,
    };
  }
  return link;
}

// 富文本可能在可见文字中再写一次仓库名、执行标题或运行编号。
export function redactRunText(
  text: string,
  link: RunLink,
  reference?: FeedbackRunReference,
) {
  const ids = new Set([
    String(link.runId),
    link.jobId?.toString(),
    reference?.repositoryId,
    reference?.executionId.toLowerCase(),
    reference?.bindingId.toLowerCase(),
  ]);
  return text
    .replace(webLink, ' ')
    .replace(/[\w.-]+\/[\w.-]+/gu, (name) =>
      name.toLowerCase().replace(/\.+$/u, '') === link.repository ? ' ' : name,
    )
    .replace(/[\w-]+/gu, (token) =>
      ids.has(token.toLowerCase()) ? ' ' : token,
    );
}

const executionStates = {
  queued: '排队中',
  running: '运行中',
  cancelling: '正在取消',
  completed: '运行成功',
  failed: '运行失败',
  timed_out: '运行超时',
  cancelled: '已取消',
  unknown: '状态未确认',
};
const localStates = {
  PENDING: '等待中',
  DISPATCHING: '派发中',
  RUNNING: '运行中',
  COMPLETED: '已完成',
  INCOMPLETE: '结果不完整',
  FAILED: '失败',
  CANCELLED: '已取消',
  TIMED_OUT: '等待超时',
};
const categories = {
  VALIDATION_FAILED: '验证失败',
  POLICY_REJECTED: '策略拒绝',
  CANCELLED: '已取消',
  TIMEOUT: '超时',
  INFRASTRUCTURE_FAILED: '基础设施异常',
  CALLBACK_REJECTED: '回调被拒绝',
};
const checkLabels = {
  dependency_install: '依赖安装',
  lint: '代码规范检查',
  typecheck: '类型检查',
  build: '构建',
  unit_tests: '单元测试',
  integration_tests: '集成测试',
  project_checks: '项目检查',
};

// 交付权已发出时，单看失败回调无法确定远端是否已写入。只展示固定文案和检查类别。
export function codeTaskFailure(execution: {
  codeDeliveryClaimedAt: Date | null;
  codeTaskChecks: unknown;
  codeTaskTestAssessment: unknown;
  reason: string | null;
}) {
  if (execution.codeDeliveryClaimedAt)
    return '代码任务的推送或 PR 结果未能确认，请先核对 GitHub，系统不会自动重试。';
  const reports = codeTaskCheckSchema
    .array()
    .max(12)
    .safeParse(execution.codeTaskChecks);
  const tests = codeTaskTestAssessmentSchema.safeParse(
    execution.codeTaskTestAssessment,
  );
  const errors: string[] = [];
  if (reports.success)
    for (const check of reports.data)
      if (check.status === 'failed')
        errors.push(checkLabels[check.name] + '失败');
  if (tests.success) {
    if (tests.data.status === 'missing') errors.push('缺少必要测试');
    if (tests.data.status === 'not_assessed') errors.push('未完成必要测试评估');
  }
  if (errors.length) return `代码任务未推送，${errors.join('、')}。`;
  switch (execution.reason) {
    case 'Delivery was not authorized':
      return '交付授权或目标复核未通过，未推送变更。';
    case 'Approved delivery base changed':
    case 'Checked changes differ from the delivery commit':
      return '交付基准或待提交变更与检查时不一致，未推送变更。';
    case 'Code task postflight inspection did not complete':
    case 'Code task checks or test assessment did not pass':
      return '未能确认变更检查和测试评估通过，未推送变更。';
    default:
      return '代码任务在交付前停止，执行或授权校验未完成，未推送变更。';
  }
}

// 只把三个工作流中已知的阶段转成群内可见文字。名称、命令及日志不进入模型或卡片。
const stages = new Map([
  ['Check out sandbox repository without persisted credentials', '检出代码'],
  ['Bootstrap and bind the authorized delivery target', '绑定交付目标'],
  ['Run Codex on the approved commit', '执行代码开发'],
  ['Inspect complete changes and run project checks', '检查变更并验证项目'],
  ['Checkout trusted workflow implementation only', '检出分析工作流'],
  ['Bind analysis through OIDC', '绑定分析任务'],
  ['Prepare trusted isolated model image', '准备分析环境'],
  [
    'Read fixed snapshot and analyze without repository execution',
    '分析固定版本源码',
  ],
  ['Bootstrap through OIDC and fetch trusted workflow code', '初始化评审'],
  ['Review fixed PR diff and return structured result', '评审变更与提交结果'],
]);
const cleanup = new Map([
  ['Deliver result and callback', '交付结果与回调'],
  ['Safely close a bound failed analysis', '结算分析任务'],
  ['Remove temporary bootstrap context', '清理临时环境'],
  ['Mark review workflow failure', '登记评审异常'],
]);
const jobsByName = new Map([
  ['verify-executor-image', '验证执行镜像'],
  ['execute', '代码开发'],
  ['analyze', '仓库分析'],
  ['review', 'PR 评审'],
]);

function outcome(item: { status: string; conclusion: string | null }) {
  if (item.status !== 'completed')
    return item.status === 'in_progress' ? '运行中' : '等待中';
  switch (item.conclusion) {
    case 'failure':
      return '失败';
    case 'timed_out':
      return '超时';
    case 'cancelled':
      return '已取消';
    case 'success':
      return '成功';
    case 'skipped':
      return '已跳过';
    default:
      return '结果未确认';
  }
}

function failedAction(item: { status: string; conclusion: string | null }) {
  return (
    item.status === 'completed' &&
    (item.conclusion === 'failure' || item.conclusion === 'timed_out')
  );
}

export function feedbackJobSummary(
  jobs: GitHubWorkflowJob[],
  link: Pick<RunLink, 'jobId' | 'step'>,
) {
  const job = jobs.find((item) => item.id === link.jobId);
  const selected = job?.steps?.find((item) => item.number === link.step);
  if ((link.jobId && !job) || (link.step && !selected)) return null;
  const lines: string[] = [];
  if (job)
    lines.push(
      `指定任务（${jobsByName.get(job.name) ?? '工作流任务'}）${outcome(job)}`,
    );
  if (selected) {
    const name =
      stages.get(selected.name) ??
      cleanup.get(selected.name) ??
      `第 ${selected.number} 步`;
    lines.push(`指定步骤（${name}）${outcome(selected)}`);
  }
  const failures: string[] = [];
  const closing: string[] = [];
  for (const item of jobs) {
    if (!failedAction(item)) continue;
    const failed = item.steps?.filter(failedAction);
    const label = jobsByName.get(item.name) ?? '工作流任务';
    if (!failed?.length)
      failures.push(`${label + outcome(item)}，具体步骤未确认`);
    for (const step of failed ?? []) {
      const final = cleanup.get(step.name);
      const phase = final ?? stages.get(step.name) ?? `第 ${step.number} 步`;
      (final ? closing : failures).push(`${label} · ${phase}${outcome(step)}`);
    }
  }
  if (failures.length)
    lines.push(`失败阶段：${failures.slice(0, 6).join('、')}`);
  if (closing.length) lines.push(`收尾异常：${closing.slice(0, 3).join('、')}`);
  return lines;
}

function localSummary(target: BoundRun['target']) {
  const label = target.kind === 'review' ? '评审结果' : 'DeepAuto 记录';
  const lines = [`${label}：${localStates[target.record.status]}`];
  if (target.kind === 'review') {
    const publication = {
      PENDING: '等待发布',
      CLAIMED: '正在发布',
      PUBLISHED: '已发布',
      STALE: '评审版本已过期',
      UNKNOWN: '发布结果未确认',
      FAILED: '发布失败',
    };
    if (['COMPLETED', 'INCOMPLETE'].includes(target.record.status))
      lines.push(`评审意见：${publication[target.record.publicationStatus]}`);
    return lines;
  }
  const { failureCategory, testSummary, codeTaskChecks, attempt } =
    target.record;
  if (failureCategory) lines.push(`失败分类：${categories[failureCategory]}`);
  if (
    target.kind === 'analysis' &&
    attempt.job.repositoryAnalysis?.resultStatus === 'incomplete'
  )
    lines.push('分析结果不完整。');
  if (target.kind === 'code') {
    const tests = executionTestSummarySchema.safeParse(testSummary);
    if (tests.success) {
      const { total, passed, failed, skipped } = tests.data;
      lines.push(
        `测试共 ${total} 项，通过 ${passed} 项，失败 ${failed} 项，跳过 ${skipped} 项。`,
      );
    }
    const checks = z
      .array(codeTaskCheckSchema)
      .max(12)
      .safeParse(codeTaskChecks);
    if (checks.success) {
      const failed = checks.data
        .filter((c) => c.status === 'failed')
        .map((c) => checkLabels[c.name]);
      const passed = checks.data.filter((c) => c.status === 'passed').length;
      if (checks.data.length)
        lines.push(
          `项目检查通过 ${passed} 项，失败 ${failed.length} 项，未运行 ${checks.data.length - passed - failed.length} 项。`,
        );
      if (failed.length) lines.push(`失败检查：${failed.join('、')}`);
    }
  }
  return lines;
}

async function resolveFeedbackRun(
  db: PrismaClient,
  config: RunConfig,
  message: Source,
  locator: Pick<RunLink, 'runId' | 'runAttempt'>,
  phase: 'investigate' | 'deliver',
) {
  return findFeedbackRun(db, config, message, locator, phase, (identity) =>
    hasGitHubCodePermission(config.permissions, {
      repository: config.repository,
      repositoryId: config.repositoryId,
      githubUserId: identity.githubUserId,
      githubLogin: identity.githubLogin,
    }),
  );
}

export async function canDeliverFeedbackRun(
  db: PrismaClient,
  config: RunConfig,
  message: Source,
  reference: FeedbackRunReference,
) {
  const match = await resolveFeedbackRun(
    db,
    config,
    message,
    reference,
    'deliver',
  );
  return (
    !!match &&
    isDeepStrictEqual(match.reference, reference) &&
    (match.target.kind === 'review' ||
      !!config.runs.forExecution(match.target.record))
  );
}

export async function readFeedbackRunEvidence(
  db: PrismaClient,
  config: RunConfig,
  message: Source,
  link: RunLink,
) {
  if (link.repository !== config.repository.toLowerCase()) return null;
  const match = await resolveFeedbackRun(
    db,
    config,
    message,
    link,
    'investigate',
  );
  if (!match) return null;
  const { reference, target } = match;
  const { runId, runAttempt, executionId, repositoryId } = reference;
  const readStatus =
    target.kind === 'review'
      ? () =>
          config.runs.review({
            executionId,
            externalRunId: BigInt(runId),
            externalRunAttempt: runAttempt,
            repositoryId,
            repository: config.repository,
          })
      : config.runs.forExecution(target.record);
  if (!readStatus) return null;
  let state: ExecutorExecutionState;
  try {
    state = await readStatus();
  } catch {
    // 标题、轮次或外部查询无法确认时，不展示本地记录，也不继续读步骤。
    return null;
  }
  const label = { analysis: '仓库分析', code: '代码开发', review: 'PR 评审' }[
    target.kind
  ];
  const unsettled = ['queued', 'running', 'cancelling', 'unknown'].includes(
    state,
  );
  const active = unsettled || target.record.status === 'RUNNING';
  const facts = [
    `任务类型：${label}`,
    `GitHub Actions：${executionStates[state]}`,
  ];
  if (!unsettled) facts.push(...localSummary(target));
  const failed = state === 'failed' || state === 'timed_out';
  const warning =
    state !== 'completed' ||
    target.record.status !== 'COMPLETED' ||
    (target.kind === 'review' &&
      target.record.publicationStatus !== 'PUBLISHED') ||
    (target.kind === 'analysis' &&
      target.record.attempt.job.repositoryAnalysis?.resultStatus ===
        'incomplete');
  if (link.jobId || (failed && !active)) {
    let jobs: GitHubWorkflowJob[];
    try {
      jobs = await config.runs.jobs({
        repository: config.repository,
        runId,
        runAttempt,
      });
    } catch {
      // 指定 Job 时必须证明归属；普通运行仍可报告已核实的状态。
      if (link.jobId) return null;
      return {
        reference,
        summary: [...facts, '无法核实本轮的失败步骤。'].join('\n'),
        active,
        warning,
      };
    }
    const steps = feedbackJobSummary(jobs, link);
    if (!steps) return null;
    if (!active) facts.push(...steps);
    if (failed && !active && !jobs.some(failedAction))
      facts.push('本轮未找到可以核实的失败任务或步骤。');
  }
  return { reference, summary: facts.join('\n'), active, warning };
}
