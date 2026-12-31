import {
  codexFeishuAgentCapabilityId,
  codexFeishuCapabilityId,
  codexFeishuOfficeCapabilityId,
  codexSmokeCapabilityId,
  codexSmokeRepositoryId,
  createAdmittedSnapshot,
  nativeCapability,
} from '@deepauto/contracts';
import type { Prisma } from './generated/prisma/client';

const agentSnapshot = createAdmittedSnapshot(
  codexFeishuAgentCapabilityId,
  'feishu',
);
const agentPolicy = {
  capabilityPolicyHash: agentSnapshot.policyHash,
  capabilityPolicy: { equals: agentSnapshot.policy },
};

function nativePolicy(version: number) {
  const snapshot = createAdmittedSnapshot(nativeCapability(version), 'feishu');
  return {
    capabilityPolicyHash: snapshot.policyHash,
    capabilityPolicy: { equals: snapshot.policy },
  };
}

export type ExecutionRunIdentity = {
  externalRunId: bigint;
  externalRunAttempt: number;
  codeRepositoryId?: string;
  codeRepository?: string;
  smokeWorkspaceId?: string;
  feishu?: FeishuExecutionScope;
};

export type FeishuExecutionScope = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
} & (
  | { agent?: true; office?: never; native?: never }
  | {
      agent?: never;
      office: { memberId: string; groupChatId: string };
      native?: never;
    }
  | {
      agent?: never;
      office?: never;
      native: {
        version: 1 | 2;
        workflowSha: string;
        allowedGroupChatIds: readonly string[];
      };
    }
);

export type BootstrapScope =
  | 'repository.analyze.v1'
  | { analysisRepositoryId: string; analysisSupplements?: boolean }
  | { codeRepositoryId: string; codeBaseSha?: string }
  | { smokeWorkspaceId: string }
  | { feishu: FeishuExecutionScope };

const developmentJob = {
  capabilityId: 'repository.change-pr.v1',
  planConfirmation: { is: null },
  repositoryAnalysis: { is: null },
  invocation: {
    source: 'FEISHU',
    anchor: 'MESSAGE',
    larkDocComment: { is: null },
    larkMessage: {
      is: {
        kind: 'GITHUB_AUTOMATION',
        chatType: 'GROUP',
        processingState: 'WAITING_PR',
        githubAutomationRequest: { is: { developmentBaseSha: { not: null } } },
      },
    },
    githubAutomationRequest: {
      is: {
        developmentBaseSha: { not: null },
        larkMessageId: { not: null },
        authorizationSnapshot: { is: { source: 'FEISHU_OAUTH' } },
      },
    },
  },
} satisfies Prisma.JobWhereInput;

const originalCodeCapabilityWhere: Prisma.ExecutionWhereInput = {
  AND: [
    {
      OR: [
        {
          attempt: {
            job: {
              invocation: {
                larkDocComment: { is: null },
                NOT: { source: 'FEISHU', anchor: 'COMMENT' },
              },
            },
          },
        },
        {
          capabilityId: 'repository.change-pr.v1',
          attempt: {
            job: {
              capabilityId: 'repository.change-pr.v1',
              invocation: {
                source: 'FEISHU',
                anchor: 'COMMENT',
                larkMessage: { is: null },
                larkDocComment: {
                  is: {
                    state: 'WAITING_PR',
                    authorizationId: { not: null },
                    confirmationId: { not: null },
                    repositoryId: { not: null },
                  },
                },
              },
              planConfirmation: {
                is: {
                  plan: { source: 'DOC_COMMENT', state: 'EXECUTION_QUEUED' },
                },
              },
            },
          },
        },
      ],
    },
    {
      attempt: {
        job: {
          OR: [
            { capabilityId: null },
            { capabilityId: 'repository.change-pr.v1' },
          ],
          repositoryAnalysis: { is: null },
          invocation: {
            source: { in: ['FEISHU', 'GITHUB'] },
            githubAutomationRequest: { is: null },
          },
          NOT: {
            invocation: {
              larkMessage: {
                is: {
                  kind: {
                    in: [
                      'CODEX_FEISHU_QA',
                      'CODEX_FEISHU_OFFICE',
                      'REPOSITORY_ANALYSIS',
                      'GITHUB_AUTOMATION',
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
  ],
  OR: [
    { capabilityId: 'repository.change-pr.v1' },
    {
      capabilityId: null,
      attempt: {
        job: { invocation: { source: { in: ['FEISHU', 'GITHUB'] } } },
      },
    },
  ],
};

export const codeExecutionCapabilityWhere: Prisma.ExecutionWhereInput = {
  OR: [
    originalCodeCapabilityWhere,
    {
      capabilityId: 'repository.change-pr.v1',
      attempt: { job: developmentJob },
    },
  ],
};

// Only historical code may reach the null-ID compatibility path. The router
// additionally requires a current Attempt, code anchor, policy and Run binding.
export const executionBindingWhere: Prisma.ExecutionWhereInput = {
  OR: [{ capabilityId: { not: null } }, codeExecutionCapabilityWhere],
};

export function executionWorkflowScope(
  scope?: BootstrapScope,
  phase: 'bootstrap' | 'bound' = 'bootstrap',
): Prisma.ExecutionWhereInput {
  return workflowScope(scope, phase);
}

function workflowScope(
  scope: BootstrapScope | undefined,
  phase: 'bootstrap' | 'bound',
  stopMode?: 'control' | 'stopped',
): Prisma.ExecutionWhereInput {
  // An independent startExecution may also back a short-lived artifact
  // transfer. Only the verified analysis route supplies the repository scope.
  if (scope === 'repository.analyze.v1')
    return {
      capabilityId: scope,
      attempt: {
        job: { capabilityId: scope, invocation: { source: 'FEISHU' } },
      },
    };
  if (!scope) return codeExecutionCapabilityWhere;
  if ('analysisRepositoryId' in scope)
    return {
      capabilityId: 'repository.analyze.v1',
      attempt: {
        job: {
          capabilityId: 'repository.analyze.v1',
          planConfirmation: { is: null },
          repositoryAnalysis: {
            is: { repositoryId: scope.analysisRepositoryId },
          },
          invocation: {
            source: 'FEISHU',
            anchor: 'MESSAGE',
            repositoryId: scope.analysisRepositoryId,
            larkMessage: { is: { kind: 'REPOSITORY_ANALYSIS' } },
          },
        },
      },
    };
  if ('codeRepositoryId' in scope)
    return {
      AND: [
        codeExecutionCapabilityWhere,
        {
          attempt: {
            job: {
              invocation: { repositoryId: scope.codeRepositoryId },
              OR: [
                developmentJob,
                {
                  capabilityId: 'repository.change-pr.v1',
                  planConfirmation: {
                    is: {
                      plan: {
                        source: 'DOC_COMMENT',
                        repositoryId: scope.codeRepositoryId,
                      },
                    },
                  },
                  invocation: {
                    source: 'FEISHU',
                    anchor: 'COMMENT',
                    larkMessage: { is: null },
                    larkDocComment: {
                      is: {
                        repositoryId: scope.codeRepositoryId,
                        state: 'WAITING_PR',
                      },
                    },
                  },
                },
                {
                  planConfirmation: { is: null },
                  invocation: {
                    source: 'GITHUB',
                    anchor: { in: ['ISSUE', 'PULL_REQUEST', 'COMMENT'] },
                    larkMessage: { is: null },
                  },
                },
                {
                  planConfirmation: { is: null },
                  invocation: {
                    source: 'FEISHU',
                    anchor: 'MESSAGE',
                    larkMessage: { is: { kind: 'CHAT' } },
                  },
                },
                {
                  planConfirmation: { isNot: null },
                  invocation: {
                    source: 'FEISHU',
                    anchor: 'MESSAGE',
                    larkMessage: { is: { kind: 'PLAN_EXECUTION' } },
                  },
                },
              ],
            },
          },
        },
      ],
    };
  if ('feishu' in scope) {
    const office = scope.feishu.office;
    const native = scope.feishu.native;
    const noCancellation = { cancellationRequest: { is: null } };
    const cancelling: Prisma.ExecutionWhereInput = {
      cancellationRequest: {
        is: { status: { in: ['REQUESTED', 'DISPATCHED'] } },
      },
    };
    const policy = native
      ? nativePolicy(native.version)
      : scope.feishu.agent
        ? agentPolicy
        : {};
    const capabilityId = native
      ? nativeCapability(native.version)
      : office
        ? codexFeishuOfficeCapabilityId
        : scope.feishu.agent
          ? codexFeishuAgentCapabilityId
          : codexFeishuCapabilityId;
    return {
      capabilityId,
      ...policy,
      ...(native && phase === 'bound' && stopMode
        ? stopMode === 'control'
          ? { OR: [noCancellation, cancelling] }
          : cancelling
        : noCancellation),
      attempt: {
        job: {
          capabilityId,
          ...policy,
          repositoryAnalysis: { is: null },
          planConfirmation: { is: null },
          invocation: {
            source: 'FEISHU',
            workspaceId: scope.feishu.workspaceId,
            actorId: office?.memberId,
            repositoryId: codexSmokeRepositoryId,
            larkMessage: {
              is: {
                kind: office ? 'CODEX_FEISHU_OFFICE' : 'CODEX_FEISHU_QA',
                ...(!native && { nativeRun: { is: null } }),
                ...(native && {
                  nativeRun: {
                    is: {
                      version: native.version,
                      workflowSha:
                        phase === 'bound' ? native.workflowSha : null,
                    },
                  },
                  finalText: null,
                  OR: [
                    { chatType: 'P2P' },
                    {
                      chatType: 'GROUP',
                      chatId: { in: [...native.allowedGroupChatIds] },
                    },
                  ],
                }),
                ...((scope.feishu.agent || native) && {
                  contextSource: 'UNCLASSIFIED',
                  codexEffort: { not: null },
                  cancelledAt: null,
                }),
                ...(office
                  ? {
                      OR: [
                        { chatType: 'P2P' },
                        { chatType: 'GROUP', chatId: office.groupChatId },
                      ],
                    }
                  : {}),
                appId: scope.feishu.appId,
                tenantKey: scope.feishu.tenantKey,
              },
            },
          },
        },
      },
    } satisfies Prisma.ExecutionWhereInput;
  }
  return {
    capabilityId: codexSmokeCapabilityId,
    attempt: {
      job: {
        capabilityId: codexSmokeCapabilityId,
        repositoryAnalysis: { is: null },
        planConfirmation: { is: null },
        invocation: {
          source: 'INTERNAL' as const,
          workspaceId: scope.smokeWorkspaceId,
          repositoryId: codexSmokeRepositoryId,
        },
      },
    },
  } satisfies Prisma.ExecutionWhereInput;
}

export function runWorkflowScope(
  run?: ExecutionRunIdentity,
): Prisma.ExecutionWhereInput {
  return executionWorkflowScope(
    run?.feishu
      ? { feishu: run.feishu }
      : run?.smokeWorkspaceId !== undefined
        ? { smokeWorkspaceId: run.smokeWorkspaceId }
        : run?.codeRepositoryId !== undefined
          ? { codeRepositoryId: run.codeRepositoryId }
          : undefined,
    'bound',
  );
}

// 只给原生停止信号和停止回执使用。普通领取、模型代理、业务回调仍要求从未登记取消。
export function nativeControlScope(
  run: ExecutionRunIdentity,
  mode: 'control' | 'stopped',
): Prisma.ExecutionWhereInput {
  if (!run.feishu?.native) throw new Error('NATIVE_CONTROL_SCOPE_DENIED');
  return workflowScope({ feishu: run.feishu }, 'bound', mode);
}
