import { executionProfile } from '@deepauto/contracts';
import type { GitHubWorkflowController } from '@deepauto/github';
import {
  GitHubActionsExecutor,
  type GitHubActionsExecutorConfig,
} from './github-actions-executor';

// Selection is server-owned; no caller-supplied workflow or repository URL.
export class GitHubActionsAnalysisExecutor extends GitHubActionsExecutor {
  constructor(
    config: Omit<GitHubActionsExecutorConfig, 'workflow' | 'workflowRef'>,
    controller: GitHubWorkflowController,
  ) {
    const {
      id,
      policy: { workflow, workflowRef },
    } = executionProfile('repository.analyze.v1');
    super({ ...config, workflow, workflowRef }, controller, id);
  }
}
