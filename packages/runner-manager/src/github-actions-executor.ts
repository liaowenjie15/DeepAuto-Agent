import {
  codexSmokeCapabilityId,
  codexSmokeRepository,
  codexSmokeRepositoryId,
  defaultExecutionCapabilityId,
  type ExecutionCapability,
  executionProfile,
  expectedRunTitle,
} from '@deepauto/contracts';
import type {
  GitHubWorkflowController,
  GitHubWorkflowDispatch,
  GitHubWorkflowRun,
} from '@deepauto/github';
import { isRetryableGitHubRequestError } from '@deepauto/github';
import { z } from 'zod';

const githubActionsExecutorConfigSchema = z.object({
  repository: z
    .string()
    .trim()
    .regex(/^[^/\s]+\/[^/\s]+$/, 'Repository must be owner/repository'),
  repositoryId: z.string().trim().min(1, 'Repository ID is required'),
  workflow: z.string().trim().min(1),
  workflowRef: z.string().trim().min(1),
});

const githubActionsExecutionRequestSchema = z.object({
  executionId: z
    .string()
    .min(1)
    .refine((value) => value === value.trim()),
  bootstrapCapability: z.string().trim().min(43).max(128).optional(),
  externalRunId: z.bigint().positive().optional(),
  externalRunAttempt: z.number().int().positive().optional(),
});

export type GitHubActionsExecutorConfig = z.input<
  typeof githubActionsExecutorConfigSchema
>;

export type GitHubActionsExecutionRequest = z.input<
  typeof githubActionsExecutionRequestSchema
>;

export type GitHubActionsExecutionResult = {
  executionRef: string;
};

export type ExecutorExecutionState =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'unknown';

export type ExecutorExecutionStatus = {
  executionRef: string;
  state: ExecutorExecutionState;
  externalRunId?: bigint;
  externalUrl?: string;
};

export type ExecutorAdapter = {
  start(
    request: GitHubActionsExecutionRequest,
  ): Promise<GitHubActionsExecutionResult>;
  getStatus(
    request: GitHubActionsExecutionRequest,
  ): Promise<ExecutorExecutionStatus>;
  cancel(
    request: GitHubActionsExecutionRequest,
  ): Promise<ExecutorExecutionStatus>;
};

export class ExecutorStartError extends Error {
  override readonly name = 'ExecutorStartError';

  constructor(
    readonly retryable: boolean,
    cause: unknown,
  ) {
    super('GitHub Actions dispatch failed', { cause });
  }
}

export function isRetryableExecutorStartError(
  error: unknown,
): error is ExecutorStartError {
  return (
    error instanceof Error &&
    error.name === 'ExecutorStartError' &&
    'retryable' in error &&
    error.retryable === true
  );
}

function executionRef(repository: string, executionId: string): string {
  return `github-actions:${repository}:${executionId}`;
}

function questionRunAttempt(capabilityId: ExecutionCapability['id']) {
  const { runAttempt } = executionProfile(capabilityId);
  return runAttempt === 'existing-policy' ? undefined : runAttempt;
}

function executionStateForWorkflowRun(
  workflowRun: GitHubWorkflowRun | null,
  capabilityId: ExecutionCapability['id'],
): ExecutorExecutionState {
  if (!workflowRun) return 'queued';
  if (workflowRun.status === 'queued') return 'queued';
  if (workflowRun.status === 'in_progress') return 'running';
  if (workflowRun.status !== 'completed') return 'unknown';
  if (workflowRun.conclusion === 'success') return 'completed';
  if (workflowRun.conclusion === 'cancelled') return 'cancelled';
  if (
    workflowRun.conclusion === 'timed_out' &&
    questionRunAttempt(capabilityId)
  )
    return 'timed_out';
  if (
    workflowRun.conclusion === 'failure' ||
    workflowRun.conclusion === 'timed_out'
  ) {
    return 'failed';
  }
  return questionRunAttempt(capabilityId) ? 'failed' : 'unknown';
}

function toGitHubRunId(externalRunId: bigint): number {
  const runId = Number(externalRunId);
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    throw new Error('GitHub workflow run ID must be a safe positive integer');
  }
  return runId;
}

export class GitHubActionsExecutor implements ExecutorAdapter {
  readonly #configuration: z.infer<typeof githubActionsExecutorConfigSchema>;

  constructor(
    configuration: GitHubActionsExecutorConfig,
    private readonly controller: GitHubWorkflowController,
    readonly capabilityId: ExecutionCapability['id'] = defaultExecutionCapabilityId,
  ) {
    this.#configuration =
      githubActionsExecutorConfigSchema.parse(configuration);
    const { policy: capability, repositorySource } =
      executionProfile(capabilityId);
    if (
      this.#configuration.workflow !== capability.workflow ||
      this.#configuration.workflowRef !== capability.workflowRef ||
      (repositorySource === 'fixed-codex' &&
        (this.#configuration.repository !== codexSmokeRepository ||
          this.#configuration.repositoryId !== codexSmokeRepositoryId))
    ) {
      throw new Error('GitHub Actions workflow is not registered');
    }
  }

  isConfiguredForRepository(repositoryId: string): boolean {
    return this.#configuration.repositoryId === repositoryId;
  }

  async start(
    request: GitHubActionsExecutionRequest,
  ): Promise<GitHubActionsExecutionResult> {
    const parsedRequest = githubActionsExecutionRequestSchema.parse(request);
    if (
      questionRunAttempt(this.capabilityId) &&
      !parsedRequest.bootstrapCapability
    ) {
      throw new Error(
        this.capabilityId === codexSmokeCapabilityId
          ? 'Codex smoke bootstrap capability is required'
          : 'Feishu Codex bootstrap capability is required',
      );
    }
    const dispatch: GitHubWorkflowDispatch = {
      repository: this.#configuration.repository,
      workflow: this.#configuration.workflow,
      ref: this.#configuration.workflowRef,
      inputs: {
        execution_id: parsedRequest.executionId,
        ...(parsedRequest.bootstrapCapability
          ? { bootstrap_capability: parsedRequest.bootstrapCapability }
          : {}),
      },
    };

    try {
      await this.controller.dispatch(dispatch);
    } catch (error) {
      throw new ExecutorStartError(isRetryableGitHubRequestError(error), error);
    }
    return {
      executionRef: executionRef(
        this.#configuration.repository,
        parsedRequest.executionId,
      ),
    };
  }

  async getStatus(
    request: GitHubActionsExecutionRequest,
  ): Promise<ExecutorExecutionStatus> {
    const parsedRequest = githubActionsExecutionRequestSchema.parse(request);
    const workflowRun = await this.readBoundRun(parsedRequest, 'status');
    return {
      executionRef: executionRef(
        this.#configuration.repository,
        parsedRequest.executionId,
      ),
      state: executionStateForWorkflowRun(workflowRun, this.capabilityId),
      externalRunId: workflowRun ? BigInt(workflowRun.id) : undefined,
      externalUrl: workflowRun?.url,
    };
  }

  async cancel(
    request: GitHubActionsExecutionRequest,
    beforeCancelRun?: () => Promise<boolean>,
    assertCanSend?: () => Promise<void>,
  ): Promise<ExecutorExecutionStatus> {
    // GitHub cancellation targets the whole Run, including any newer attempt.
    if (questionRunAttempt(this.capabilityId)) return this.getStatus(request);

    const parsedRequest = githubActionsExecutionRequestSchema.parse(request);
    const workflowRun = await this.readBoundRun(parsedRequest, 'cancel');
    const state = executionStateForWorkflowRun(workflowRun, this.capabilityId);
    if (
      !workflowRun ||
      (state !== 'queued' && state !== 'running') ||
      (beforeCancelRun && !(await beforeCancelRun()))
    ) {
      return {
        executionRef: executionRef(
          this.#configuration.repository,
          parsedRequest.executionId,
        ),
        state,
        externalRunId: workflowRun ? BigInt(workflowRun.id) : undefined,
        externalUrl: workflowRun?.url,
      };
    }

    if (parsedRequest.externalRunAttempt === undefined)
      throw new Error('GitHub workflow run identity mismatch');
    await this.controller.cancelRun(
      {
        repository: this.#configuration.repository,
        runId: workflowRun.id,
      },
      {
        runAttempt: parsedRequest.externalRunAttempt,
        displayTitle: expectedRunTitle(
          this.capabilityId,
          parsedRequest.executionId,
        ),
      },
      assertCanSend,
    );
    return {
      executionRef: executionRef(
        this.#configuration.repository,
        parsedRequest.executionId,
      ),
      state: 'cancelling',
      externalRunId: BigInt(workflowRun.id),
      externalUrl: workflowRun.url,
    };
  }

  private async readBoundRun(
    request: GitHubActionsExecutionRequest,
    operation: 'status' | 'cancel',
  ): Promise<GitHubWorkflowRun | null> {
    if (request.externalRunId === undefined) return null;
    const runId = toGitHubRunId(request.externalRunId);
    const runAttempt =
      questionRunAttempt(this.capabilityId) ?? request.externalRunAttempt;
    if (
      runAttempt === undefined ||
      (request.externalRunAttempt !== undefined &&
        request.externalRunAttempt !== runAttempt)
    )
      throw new Error('GitHub workflow run identity mismatch');
    // A read can target the persisted attempt even after a rerun. The
    // cancellation endpoint acts on the entire Run, so confirm its latest
    // attempt is still the one we own before claiming the side effect.
    const run = await this.controller.getRun({
      repository: this.#configuration.repository,
      runId,
      ...(operation === 'status' ? { runAttempt } : {}),
    });
    if (
      !run ||
      run.id !== runId ||
      run.runAttempt !== runAttempt ||
      run.displayTitle !==
        expectedRunTitle(this.capabilityId, request.executionId)
    ) {
      throw new Error('GitHub workflow run identity mismatch');
    }
    return run;
  }
}
