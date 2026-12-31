import { createHash, randomBytes } from 'node:crypto';
import {
  type CodexFeishuEffort,
  codexFeishuNativeTextSchema,
  codexFeishuPilotTextSchema,
  codexFeishuRunAttempt,
  codexSmokeInstruction,
  codexSmokeReferenceFromSourceEvent,
  codexSmokeRepositoryId,
  codexSmokeRunAttempt,
} from '@deepauto/contracts';
import {
  type BootstrapScope,
  type ExecutionRunIdentity,
  executionWorkflowScope,
  type FeishuExecutionScope,
  runWorkflowScope,
} from './execution-scope';
import {
  AttemptStatus,
  JobStatus,
  type Prisma,
  type PrismaClient,
} from './generated/prisma/client';
import {
  developmentTargetSelect,
  matchesDevelopmentTarget,
} from './github-automation';
import type { CodexSupplementPilot } from './lark-codex-supplement';
import { isLarkAgentText } from './lark-responder';
import type { LarkTokenCipher } from './lark-token-cipher';

export type ExecutionBootstrap = {
  executionId: string;
  attemptId: string;
  instruction: string;
  codexEffort?: CodexFeishuEffort;
  smokeReference?: string;
  planBase?: { ref: string; sha: string };
  commentDelivery?: true;
  codeSupplementVersion?: 1;
  pullRequestTarget?: {
    number: number;
    headRef: string;
    headSha: string;
    repositoryId: string;
  };
};

export async function canAccessFeishuExecution(
  prisma: Pick<
    Prisma.TransactionClient,
    'workspaceMember' | 'workspaceRepository'
  >,
  scope: FeishuExecutionScope,
  invocation: { actorId: string; larkMessage: { senderOpenId: string } | null },
): Promise<boolean> {
  if (!invocation.larkMessage) return false;
  const [member, repository] = await Promise.all([
    prisma.workspaceMember.findFirst({
      where: {
        id: invocation.actorId,
        workspaceId: scope.workspaceId,
        larkOpenId: invocation.larkMessage.senderOpenId,
        active: true,
      },
      select: { id: true },
    }),
    prisma.workspaceRepository.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        providerRepositoryId: codexSmokeRepositoryId,
        enabled: true,
      },
      select: { id: true },
    }),
  ]);
  return Boolean(member && repository);
}

export type ExecutionBootstrapCapability = {
  value: string;
  hash: string;
};

export function createExecutionBootstrapCapability(): ExecutionBootstrapCapability {
  const value = randomBytes(32).toString('base64url');
  return { value, hash: hashExecutionBootstrapCapability(value) };
}

export function hashExecutionBootstrapCapability(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function consumeExecutionBootstrapCapability(
  prisma: PrismaClient,
  executionId: string,
  capability: string,
  externalRunId: bigint,
  externalRunAttempt: number,
  now = new Date(),
  scope?: BootstrapScope,
  supplementPilot?: CodexSupplementPilot,
): Promise<boolean> {
  const feishu = typeof scope === 'object' && 'feishu' in scope;
  const smoke = typeof scope === 'object' && 'smokeWorkspaceId' in scope;
  if (
    (supplementPilot &&
      (!feishu || scope.feishu.office || scope.feishu.native)) ||
    (smoke && externalRunAttempt !== codexSmokeRunAttempt) ||
    (feishu && externalRunAttempt !== codexFeishuRunAttempt)
  )
    return false;
  const capabilityHash = hashExecutionBootstrapCapability(capability);
  const where = executionWorkflowScope(scope);
  const activeClaim = {
    status: 'RUNNING' as const,
    callbackClaim: { usedAt: null, expiresAt: { gt: now } },
    cancellationRequest: { is: null },
    AND: [
      where,
      {
        attempt: {
          status: AttemptStatus.RUNNING,
          job: { status: JobStatus.RUNNING, cancelledAt: null },
        },
      },
    ],
  };
  return prisma.$transaction(async (transaction) => {
    const unclaimed = {
      id: executionId,
      ...activeClaim,
      ...(!scope || (typeof scope === 'object' && 'codeRepositoryId' in scope)
        ? { capabilityId: 'repository.change-pr.v1' }
        : {}),
      externalRunId: null,
      bootstrapCapabilityHash: capabilityHash,
      bootstrapUsedAt: null,
      bootstrapExpiresAt: { gt: now },
    };
    if (feishu) {
      const candidate = await transaction.execution.findFirst({
        where: unclaimed,
        select: {
          attempt: {
            select: {
              job: {
                select: {
                  invocation: {
                    select: {
                      actorId: true,
                      larkMessage: {
                        select: {
                          senderOpenId: true,
                          chatType: true,
                          chatId: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      if (
        !candidate ||
        !(await canAccessFeishuExecution(
          transaction,
          scope.feishu,
          candidate.attempt.job.invocation,
        ))
      )
        return false;
      const { actorId, larkMessage } = candidate.attempt.job.invocation;
      if (
        supplementPilot &&
        (actorId !== supplementPilot.memberId ||
          !larkMessage ||
          (larkMessage.chatType === 'GROUP' &&
            larkMessage.chatId !== supplementPilot.groupChatId))
      )
        return false;
    }
    // 协议只在首次绑定 Run 时协商。历史任务没有派发时核实的绑定版本，不能补开窗口。
    const codeBaseSha =
      typeof scope === 'object' && 'codeRepositoryId' in scope
        ? scope.codeBaseSha
        : undefined;
    const code =
      codeBaseSha &&
      (await transaction.execution.findFirst({
        where: {
          ...unclaimed,
          codeBindingId: { not: null },
          codeBindingVersion: { gt: 0 },
          codeSupplementPhase: null,
        },
        select: { id: true },
      }));
    const consumed = await transaction.execution.updateMany({
      where: {
        ...unclaimed,
        ...(!code && {
          NOT: {
            attempt: {
              job: {
                invocation: {
                  githubAutomationRequest: {
                    is: { developmentBaseSha: { not: null } },
                  },
                },
              },
            },
          },
        }),
      },
      data: {
        externalRunId,
        externalRunAttempt,
        ...((supplementPilot || (feishu && scope.feishu.agent)) && {
          codexSupplementPhase: 'OPEN',
        }),
        ...(code && { codeSupplementPhase: 'OPEN', codeBaseSha }),
        bootstrapCapabilityHash: null,
        bootstrapUsedAt: now,
      },
    });
    if (consumed.count === 1) {
      // 首次领取时将 OIDC 验证的工作流提交与 Run 一起固定，后续取件、模型调用和交付不得换版。
      if (feishu && scope.feishu.native) {
        const bound = await transaction.larkNativeRun.updateMany({
          where: {
            version: scope.feishu.native.version,
            workflowSha: null,
            deadlineAt: { gt: now },
            message: {
              invocation: {
                job: { attempts: { some: { execution: { id: executionId } } } },
              },
            },
          },
          data: { workflowSha: scope.feishu.native.workflowSha },
        });
        if (bound.count !== 1) throw new Error('NATIVE_BINDING_CHANGED');
      }
      // 仅首次绑定能协商分析补充协议。同一运行重复领取不能重新开窗或升级旧协议。
      if (
        typeof scope === 'object' &&
        'analysisRepositoryId' in scope &&
        scope.analysisSupplements
      ) {
        const opened = await transaction.repositoryAnalysis.updateMany({
          where: {
            repositoryId: scope.analysisRepositoryId,
            supplementPhase: null,
            startedAt: null,
            finishedAt: null,
            job: {
              capabilityId: 'repository.analyze.v1',
              attempts: { some: { execution: { id: executionId } } },
            },
          },
          data: { supplementPhase: 'OPEN' },
        });
        if (opened.count !== 1)
          throw new Error('ANALYSIS_SUPPLEMENT_BINDING_CHANGED');
      }
      return true;
    }
    // 问答和已协商代码补充的引导仅限首次领取。其他历史协议允许原 Run 重新取件。
    if (smoke || feishu) return false;

    const execution = await transaction.execution.findFirst({
      where: {
        id: executionId,
        ...activeClaim,
        codeSupplementPhase: null,
        externalRunId,
        externalRunAttempt,
      },
      select: { id: true },
    });
    return execution !== null;
  });
}

export async function getActiveExecutionBootstrap(
  prisma: PrismaClient,
  executionId: string,
  now = new Date(),
  cipher?: LarkTokenCipher,
  run?: ExecutionRunIdentity,
  codeRepositoryId?: string,
  commentTrust?: { workspaceId?: string; appId: string; tenantKey: string },
): Promise<ExecutionBootstrap | null> {
  if (run?.feishu && run.externalRunAttempt !== codexFeishuRunAttempt)
    return null;
  const execution = await prisma.execution.findFirst({
    where: {
      id: executionId,
      AND: [
        !run && codeRepositoryId !== undefined
          ? executionWorkflowScope({ codeRepositoryId })
          : runWorkflowScope(run),
      ],
      status: 'RUNNING',
      externalRunId: run?.externalRunId,
      externalRunAttempt: run?.externalRunAttempt,
      bootstrapUsedAt: run?.feishu ? { not: null } : undefined,
      callbackClaim: { usedAt: null, expiresAt: { gt: now } },
      cancellationRequest: { is: null },
      attempt: {
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
    },
    select: {
      id: true,
      attemptId: true,
      codeSupplementPhase: true,
      codeBaseSha: true,
      codeBindingId: true,
      codeBindingVersion: true,
      attempt: {
        select: {
          job: {
            select: {
              id: true,
              invocation: {
                select: {
                  instruction: true,
                  id: true,
                  repositoryId: true,
                  larkDocComment: {
                    select: {
                      workspaceId: true,
                      appId: true,
                      tenantKey: true,
                      senderOpenId: true,
                      confirmationId: true,
                      repositoryId: true,
                      repository: true,
                      headSha: true,
                      headRef: true,
                      pullRequestNumber: true,
                      authorization: {
                        select: {
                          source: true,
                          githubUserId: true,
                          githubIdentityBindingId: true,
                          bindingVersion: true,
                          workspaceId: true,
                          actorId: true,
                          repositoryId: true,
                          repository: true,
                        },
                      },
                    },
                  },
                  workspaceId: true,
                  sourceEventId: true,
                  actorId: true,
                  larkMessage: {
                    select: {
                      id: true,
                      kind: true,
                      senderOpenId: true,
                      codexEffort: true,
                    },
                  },
                  githubAutomationRequest: {
                    select: {
                      ...developmentTargetSelect,
                      authorizationSnapshot: {
                        select: {
                          githubIdentityBindingId: true,
                          bindingVersion: true,
                        },
                      },
                    },
                  },
                },
              },
              planConfirmation: {
                select: {
                  executionInstructionEncrypted: true,
                  confirmationInvocationId: true,
                  actorId: true,
                  plan: {
                    select: {
                      baseRef: true,
                      baseSha: true,
                      sourceInvocationId: true,
                      repositoryId: true,
                      repository: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!execution) return null;
  const job = execution.attempt.job;
  if (run?.feishu) {
    const text = (
      run.feishu.native
        ? codexFeishuNativeTextSchema
        : codexFeishuPilotTextSchema
    ).safeParse(job.invocation.instruction);
    if (
      !text.success ||
      (run.feishu.agent && !isLarkAgentText(text.data)) ||
      !(await canAccessFeishuExecution(prisma, run.feishu, job.invocation))
    )
      return null;
    return {
      executionId: execution.id,
      attemptId: execution.attemptId,
      instruction: text.data,
      ...(!run.feishu.office &&
        job.invocation.larkMessage?.codexEffort && {
          codexEffort: job.invocation.larkMessage.codexEffort,
        }),
    };
  }
  if (run?.smokeWorkspaceId !== undefined) {
    const smokeReference = codexSmokeReferenceFromSourceEvent(
      run.smokeWorkspaceId,
      job.invocation.sourceEventId,
    );
    if (!smokeReference) return null;
    return {
      executionId: execution.id,
      attemptId: execution.attemptId,
      instruction: codexSmokeInstruction(smokeReference),
      smokeReference,
    };
  }
  const doc = job.invocation.larkDocComment;
  let pullRequestTarget: ExecutionBootstrap['pullRequestTarget'];
  const development = job.invocation.githubAutomationRequest;
  const message = job.invocation.larkMessage;
  if (development) {
    if (
      doc ||
      job.planConfirmation ||
      message?.kind !== 'GITHUB_AUTOMATION' ||
      !execution.codeSupplementPhase ||
      development.authorizationSnapshot.githubIdentityBindingId !==
        execution.codeBindingId ||
      development.authorizationSnapshot.bindingVersion !==
        execution.codeBindingVersion ||
      !matchesDevelopmentTarget(development, {
        ...job.invocation,
        invocationId: job.invocation.id,
        messageId: message.id,
      })
    )
      return null;
    if (development.pullRequestNumber !== null) {
      if (!development.headRef || !development.headSha) return null;
      pullRequestTarget = {
        number: development.pullRequestNumber,
        headRef: development.headRef,
        headSha: development.headSha,
        repositoryId: development.repositoryId,
      };
    }
  }
  if (
    execution.codeSupplementPhase &&
    (doc ||
      !execution.codeBaseSha ||
      !message ||
      (message.kind === 'GITHUB_AUTOMATION' && !development))
  )
    return null;
  if (doc) {
    const grant = doc.authorization;
    const confirmation = job.planConfirmation;
    const repoId = run?.codeRepositoryId ?? codeRepositoryId;
    if (
      !commentTrust?.workspaceId ||
      !repoId ||
      !grant ||
      grant.source !== 'FEISHU_OAUTH' ||
      !confirmation ||
      !grant.githubIdentityBindingId ||
      !grant.bindingVersion ||
      commentTrust.workspaceId !== doc.workspaceId ||
      commentTrust.appId !== doc.appId ||
      commentTrust.tenantKey !== doc.tenantKey ||
      doc.workspaceId !== job.invocation.workspaceId ||
      doc.repositoryId !== repoId ||
      job.invocation.repositoryId !== repoId ||
      doc.confirmationId !== confirmation.confirmationInvocationId ||
      confirmation.actorId !== job.invocation.actorId ||
      confirmation.plan.sourceInvocationId !== job.invocation.id ||
      confirmation.plan.repositoryId !== repoId ||
      confirmation.plan.repository !== doc.repository ||
      grant.workspaceId !== doc.workspaceId ||
      grant.actorId !== job.invocation.actorId ||
      grant.repositoryId !== repoId ||
      grant.repository !== doc.repository ||
      !(await prisma.workspaceMember.findFirst({
        where: {
          id: grant.actorId,
          workspaceId: grant.workspaceId,
          active: true,
          larkOpenId: doc.senderOpenId,
          githubUserId: grant.githubUserId,
          role: { in: ['OPERATOR', 'ADMIN'] },
          githubIdentityBinding: {
            is: {
              id: grant.githubIdentityBindingId,
              version: grant.bindingVersion,
              githubUserId: grant.githubUserId,
              invalidatedAt: null,
            },
          },
          workspace: {
            repositories: {
              some: {
                providerRepositoryId: repoId,
                enabled: true,
                OR: [
                  { repositoryFullName: null },
                  { repositoryFullName: grant.repository },
                ],
              },
            },
          },
        },
        select: { id: true },
      }))
    )
      return null;
    if (doc.pullRequestNumber !== null) {
      if (
        !doc.headRef ||
        doc.headRef === 'main' ||
        !doc.headSha ||
        !/^[a-f0-9]{40}$/.test(doc.headSha)
      )
        return null;
      pullRequestTarget = {
        number: doc.pullRequestNumber,
        headRef: doc.headRef,
        headSha: doc.headSha,
        repositoryId: repoId,
      };
    } else if (doc.headRef || doc.headSha) return null;
  }

  let instruction = job.invocation.instruction;
  if (job.planConfirmation) {
    if (!cipher) return null;
    instruction = cipher.decrypt(
      job.planConfirmation.executionInstructionEncrypted,
      `plan-execution:${job.invocation.workspaceId}:${job.id}`,
    );
  }
  return {
    executionId: execution.id,
    attemptId: execution.attemptId,
    ...(doc ? { commentDelivery: true as const } : {}),
    ...(execution.codeSupplementPhase && { codeSupplementVersion: 1 as const }),
    ...(development?.developmentBaseSha && {
      planBase: { ref: 'main', sha: development.developmentBaseSha },
    }),
    ...(pullRequestTarget ? { pullRequestTarget } : {}),
    instruction,
    ...(job.planConfirmation
      ? {
          planBase: {
            ref: job.planConfirmation.plan.baseRef,
            sha: job.planConfirmation.plan.baseSha,
          },
        }
      : {}),
  };
}
