import type { GitHubWorkflowController } from '@deepauto/github';
import { z } from 'zod';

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
}
