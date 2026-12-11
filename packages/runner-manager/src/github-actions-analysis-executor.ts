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
    super(
      { ...config, workflow: 'deepauto-analyze.yml', workflowRef: 'main' },
      controller,
      'repository.analyze.v1',
    );
  }
}
