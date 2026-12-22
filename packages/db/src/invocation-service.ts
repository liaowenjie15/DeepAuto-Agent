import {
  codexSmokeCapabilityId,
  codexSmokeInstruction,
  codexSmokeRepositoryId,
  codexSmokeSourceEventId,
  createAdmittedSnapshot,
  defaultExecutionCapabilityId,
  type ExecutionCapabilitySnapshot,
  isFeishuCodexCapability,
  resolveQueuedExecution,
} from '@deepauto/contracts';
import { lockGitHubCommentAuthority } from './authorization';
import type {
  Invocation,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';

export type CreateInvocationJobInput = {
  source: 'feishu' | 'github' | 'internal';
  workspaceId: string;
  actorId: string;
  githubCommentAuthorId?: string;
  conversationKey: string;
  anchor: 'message' | 'issue' | 'pull-request' | 'comment';
  instruction: string;
  sourceEventId: string;
  receivedAt: Date;
  idempotencyKey: string;
  repositoryId?: string;
  capabilitySnapshot?: ExecutionCapabilitySnapshot;
};

export type InvocationJob = {
  invocation: Invocation;
  job: {
    id: string;
    conversationKey: string;
    idempotencyKey: string;
    status: string;
  };
  created: boolean;
};

export class GitHubCommentIdentityConflict extends Error {
  constructor() {
    super('GITHUB_COMMENT_IDENTITY_CONFLICT');
  }
}

const sourceMap = {
  feishu: 'FEISHU',
  github: 'GITHUB',
  internal: 'INTERNAL',
} as const;

const anchorMap = {
  message: 'MESSAGE',
  issue: 'ISSUE',
  'pull-request': 'PULL_REQUEST',
  comment: 'COMMENT',
} as const;

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export function invocationJobData(
  conversationKey: string,
  idempotencyKey: string,
  snapshot: ExecutionCapabilitySnapshot,
) {
  return {
    conversationKey,
    idempotencyKey,
    capabilityId: snapshot.id,
    capabilityPolicyHash: snapshot.policyHash,
    capabilityPolicy: snapshot.policy as Prisma.InputJsonValue,
  };
}

export async function enqueueInvocationJob(
  transaction: Prisma.TransactionClient,
  jobId: string,
): Promise<void> {
  await transaction.outboxEvent.create({
    data: {
      jobId,
      kind: 'JOB_ENQUEUE',
      queueSequence: 0,
      dedupeKey: `job:${jobId}:enqueue`,
    },
  });
}

export async function createOrGetInvocationJob(
  prisma: PrismaClient,
  input: CreateInvocationJobInput,
): Promise<InvocationJob> {
  // Compatibility for existing code-only callers. Dedicated admissions always
  // supply a snapshot, and a supplied invalid snapshot never selects a default.
  const capabilitySnapshot =
    input.capabilitySnapshot === undefined
      ? createAdmittedSnapshot(defaultExecutionCapabilityId, input.source)
      : input.capabilitySnapshot;
  if (!capabilitySnapshot) throw new Error('INVALID_SNAPSHOT');
  if (isFeishuCodexCapability(capabilitySnapshot.id)) {
    throw new Error('Feishu Codex requires an admitted Lark message');
  }
  if (
    (input.source === 'internal') !==
    (capabilitySnapshot.id === codexSmokeCapabilityId)
  ) {
    throw new Error('Internal source and Codex smoke capability must match');
  }
  const plan = resolveQueuedExecution(
    {
      capabilityId: capabilitySnapshot.id,
      capabilityPolicyHash: capabilitySnapshot.policyHash,
      capabilityPolicy: capabilitySnapshot.policy,
    },
    sourceMap[input.source],
  );
  if (
    !plan.ok ||
    (plan.profile.id !== defaultExecutionCapabilityId &&
      plan.profile.id !== codexSmokeCapabilityId)
  )
    throw new Error('Invalid invocation capability');
  const githubCommentAuthorId =
    input.source === 'github' ? input.githubCommentAuthorId : null;
  if (input.source !== 'github' && input.githubCommentAuthorId !== undefined)
    throw new GitHubCommentIdentityConflict();
  try {
    const invocation = await prisma.$transaction(async (transaction) => {
      if (
        input.source === 'github' &&
        (input.anchor === 'message' ||
          !(await lockGitHubCommentAuthority(transaction, input)))
      )
        throw new GitHubCommentIdentityConflict();
      if (input.source === 'internal') {
        const repository = await transaction.workspaceRepository.findFirst({
          where: {
            workspaceId: input.workspaceId,
            providerRepositoryId: codexSmokeRepositoryId,
            enabled: true,
          },
          select: { id: true },
        });
        if (!repository || input.repositoryId !== codexSmokeRepositoryId) {
          throw new Error('Codex smoke repository is unavailable');
        }
      }
      const created = await transaction.invocation.create({
        data: {
          source: sourceMap[input.source],
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          githubCommentAuthorId,
          conversationKey: input.conversationKey,
          anchor: anchorMap[input.anchor],
          instruction: input.instruction,
          repositoryId: input.repositoryId,
          sourceEventId: input.sourceEventId,
          receivedAt: input.receivedAt,
          job: {
            create: invocationJobData(
              input.conversationKey,
              input.idempotencyKey,
              plan.snapshot,
            ),
          },
        },
        include: { job: true },
      });

      if (!created.job) {
        throw new Error('Created invocation has no job');
      }

      await enqueueInvocationJob(transaction, created.job.id);

      return created;
    });

    if (!invocation.job) {
      throw new Error('Created invocation has no job');
    }

    return { invocation, job: invocation.job, created: true };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;

    const sameScope = (
      stored: Invocation,
      job: { conversationKey: string; capabilityId: string | null },
    ) =>
      stored.source === sourceMap[input.source] &&
      stored.workspaceId === input.workspaceId &&
      stored.actorId === input.actorId &&
      stored.githubCommentAuthorId === githubCommentAuthorId &&
      stored.anchor === anchorMap[input.anchor] &&
      stored.repositoryId === (input.repositoryId ?? null) &&
      stored.conversationKey === input.conversationKey &&
      job.conversationKey === stored.conversationKey &&
      job.capabilityId === plan.snapshot.id;
    const invocation = await prisma.invocation.findUnique({
      where: {
        source_sourceEventId: {
          source: sourceMap[input.source],
          sourceEventId: input.sourceEventId,
        },
      },
      include: { job: true },
    });

    if (invocation?.job && sameScope(invocation, invocation.job)) {
      return { invocation, job: invocation.job, created: false };
    }
    if (invocation && input.source === 'github')
      throw new GitHubCommentIdentityConflict();
    if (invocation || input.source === 'internal')
      throw new Error('INVOCATION_SCOPE_CONFLICT');

    const job = await prisma.job.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: { invocation: true },
    });

    if (job && sameScope(job.invocation, job)) {
      return { invocation: job.invocation, job, created: false };
    }
    if (job && input.source === 'github')
      throw new GitHubCommentIdentityConflict();
    if (job) throw new Error('INVOCATION_SCOPE_CONFLICT');
    throw error;
  }
}

export function enqueueCodexSmoke(
  prisma: PrismaClient,
  workspaceId: string,
  reference: string,
): Promise<InvocationJob> {
  const sourceEventId = codexSmokeSourceEventId(workspaceId, reference);
  return createOrGetInvocationJob(prisma, {
    source: 'internal',
    workspaceId,
    actorId: 'internal:codex-smoke',
    conversationKey: sourceEventId,
    anchor: 'message',
    instruction: codexSmokeInstruction(reference),
    repositoryId: codexSmokeRepositoryId,
    sourceEventId,
    receivedAt: new Date(),
    idempotencyKey: sourceEventId,
    capabilitySnapshot: createAdmittedSnapshot(
      codexSmokeCapabilityId,
      'internal',
    ),
  });
}
