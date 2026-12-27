import type { GitHubWorkflowController } from '@deepauto/github';
import { z } from 'zod';
import type { ExecutorExecutionState } from './github-actions-executor';

const configurationSchema = z.object({
  repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  repositoryId: z.string().trim().min(1),
  workflowRef: z.literal('main'),
});

export class GitHubActionsReviewExecutor {
  readonly #configuration: z.infer<typeof configurationSchema>;

  constructor(
    configuration: z.input<typeof configurationSchema>,
    private readonly controller: GitHubWorkflowController,
  ) {
    this.#configuration = configurationSchema.parse(configuration);
  }

  get repository() {
    return this.#configuration.repository;
  }

  get repositoryId() {
    return this.#configuration.repositoryId;
  }

  async start(input: {
    executionId: string;
    bootstrapCapability: string;
  }): Promise<void> {
    const executionId = z.string().trim().min(1).parse(input.executionId);
    const capability = z
      .string()
      .min(43)
      .max(128)
      .parse(input.bootstrapCapability);
    await this.controller.dispatch({
      repository: this.#configuration.repository,
      workflow: 'deepauto-review.yml',
      ref: this.#configuration.workflowRef,
      inputs: { execution_id: executionId, bootstrap_capability: capability },
    });
  }

  async getRun(runId: bigint) {
    const number = Number(runId);
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new Error('Review workflow run ID is invalid');
    }
    return this.controller.getRun({
      repository: this.#configuration.repository,
      runId: number,
    });
  }

  // 评审有独立的执行编号和标题，调查不能借用评审发布或最新轮次的对账入口。
  async getBoundStatus(input: {
    executionId: string;
    externalRunId: bigint;
    externalRunAttempt: number;
    repositoryId: string;
    repository: string;
  }): Promise<ExecutorExecutionState> {
    const runId = Number(input.externalRunId);
    if (
      !Number.isSafeInteger(runId) ||
      runId <= 0 ||
      !Number.isSafeInteger(input.externalRunAttempt) ||
      input.externalRunAttempt <= 0 ||
      !input.executionId.trim() ||
      input.executionId.trim() !== input.executionId ||
      input.repository !== this.repository ||
      input.repositoryId !== this.repositoryId
    )
      throw new Error('Invalid review execution binding');
    const run = await this.controller.getRun({
      repository: this.repository,
      runId,
      runAttempt: input.externalRunAttempt,
    });
    if (
      run.id !== runId ||
      run.runAttempt !== input.externalRunAttempt ||
      run.displayTitle !== `DeepAuto review ${input.executionId}`
    )
      throw new Error('Review workflow run identity mismatch');
    if (run.status === 'queued') return 'queued';
    if (run.status === 'in_progress') return 'running';
    if (run.status !== 'completed') return 'unknown';
    switch (run.conclusion) {
      case 'success':
        return 'completed';
      case 'failure':
        return 'failed';
      case 'cancelled':
        return 'cancelled';
      case 'timed_out':
        return 'timed_out';
      default:
        return 'unknown';
    }
  }
}
