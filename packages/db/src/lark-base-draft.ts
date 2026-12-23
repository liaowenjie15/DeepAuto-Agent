import type { Prisma, PrismaClient } from './generated/prisma/client';

type DraftScope = {
  workspaceId: string;
  actorId: string;
  appId: string;
  tenantKey: string;
  conversationKey: string;
  senderOpenId: string;
  invocationId: string;
};

type ExistingDraftState =
  | 'DRAFT'
  | 'RUNNING'
  | 'PARTIAL'
  | 'UNKNOWN'
  | 'COMPLETED'
  | 'CANCELLED';
type DraftTransition =
  | {
      kind: 'draft';
      encryptedPlan: string;
      expiresAt: Date;
      expectedRevision: number | null;
    }
  | { kind: 'cancel'; expectedRevision: number }
  | { kind: 'close'; expectedRevision: number }
  | { kind: 'claim'; expectedRevision: number; from: 'DRAFT' | 'PARTIAL' }
  | {
      kind: 'checkpoint';
      expectedRevision: number;
      encryptedPlan: string;
      to: 'RUNNING' | 'PARTIAL' | 'UNKNOWN' | 'COMPLETED';
    };

function draftKey(scope: DraftScope) {
  return {
    workspaceId: scope.workspaceId,
    actorId: scope.actorId,
    appId: scope.appId,
    tenantKey: scope.tenantKey,
    conversationKey: scope.conversationKey,
  };
}

export function larkBaseDraftContext(
  scope: DraftScope,
  revision: number,
): string {
  return JSON.stringify([
    'lark-base-draft.v1',
    draftKey(scope),
    scope.senderOpenId,
    revision,
  ]);
}

async function authorized(tx: Prisma.TransactionClient, scope: DraftScope) {
  const message = await tx.larkMessage.findFirst({
    where: {
      invocationId: scope.invocationId,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      senderOpenId: scope.senderOpenId,
      chatType: 'P2P',
      processingState: 'CLAIMED',
      invocation: {
        source: 'FEISHU',
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        conversationKey: scope.conversationKey,
      },
    },
    select: { id: true },
  });
  if (!message) return false;
  return Boolean(
    await tx.workspaceMember.findFirst({
      where: {
        id: scope.actorId,
        workspaceId: scope.workspaceId,
        larkOpenId: scope.senderOpenId,
        active: true,
        role: { in: ['OPERATOR', 'ADMIN'] },
      },
      select: { id: true },
    }),
  );
}

export async function getLarkBaseDraft(
  prisma: PrismaClient,
  scope: DraftScope,
) {
  return prisma.$transaction(async (tx) => {
    if (!(await authorized(tx, scope))) return null;
    const draft = await tx.larkBaseDraft.findUnique({
      where: {
        workspaceId_actorId_appId_tenantKey_conversationKey: draftKey(scope),
      },
    });
    return draft?.senderOpenId === scope.senderOpenId ? draft : null;
  });
}

export async function changeLarkBaseDraft(
  prisma: PrismaClient,
  scope: DraftScope,
  change: DraftTransition,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    if (!(await authorized(tx, scope))) return false;
    const key = { ...draftKey(scope), senderOpenId: scope.senderOpenId };
    const where = { ...key, revision: change.expectedRevision ?? undefined };
    let count: number;
    let state: ExistingDraftState;
    if (change.kind === 'draft') {
      state = 'DRAFT';
      const data = {
        revision: (change.expectedRevision ?? 0) + 1,
        state,
        expiresAt: change.expiresAt,
        encryptedPlan: change.encryptedPlan,
        executionInvocationId: null,
      };
      if (change.expectedRevision === null) {
        ({ count } = await tx.larkBaseDraft.createMany({
          data: { ...key, ...data },
          skipDuplicates: true,
        }));
      } else {
        ({ count } = await tx.larkBaseDraft.updateMany({
          where: {
            ...where,
            state: { in: ['DRAFT', 'COMPLETED', 'CANCELLED'] },
          },
          data,
        }));
      }
    } else if (change.kind === 'cancel') {
      state = 'CANCELLED';
      ({ count } = await tx.larkBaseDraft.updateMany({
        where: { ...where, state: { in: ['DRAFT', 'PARTIAL'] } },
        data: { state, encryptedPlan: '' },
      }));
    } else if (change.kind === 'close') {
      state = 'CANCELLED';
      const draft = await tx.larkBaseDraft.findFirst({
        where: { ...where, state: { in: ['RUNNING', 'UNKNOWN'] } },
        select: { executionInvocationId: true, state: true },
      });
      if (!draft?.executionInvocationId) return false;
      const finished = await tx.larkMessage.findFirst({
        where: {
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          senderOpenId: scope.senderOpenId,
          chatType: 'P2P',
          processingState: { in: ['COMPLETED', 'FAILED', 'UNKNOWN'] },
          processingFinishedAt: { lt: new Date(Date.now() - 30_000) },
          invocation: {
            id: draft.executionInvocationId,
            source: 'FEISHU',
            workspaceId: scope.workspaceId,
            actorId: scope.actorId,
            conversationKey: scope.conversationKey,
          },
        },
        select: { id: true },
      });
      if (!finished) return false;
      ({ count } = await tx.larkBaseDraft.updateMany({
        where: {
          ...where,
          state: draft.state,
          executionInvocationId: draft.executionInvocationId,
        },
        data: { state },
      }));
    } else if (change.kind === 'claim') {
      state = 'RUNNING';
      ({ count } = await tx.larkBaseDraft.updateMany({
        where: {
          ...where,
          state: change.from,
          ...(change.from === 'DRAFT' ? { expiresAt: { gt: new Date() } } : {}),
          OR: [
            { executionInvocationId: null },
            { executionInvocationId: { not: scope.invocationId } },
          ],
        },
        data: { state, executionInvocationId: scope.invocationId },
      }));
    } else {
      state = change.to;
      ({ count } = await tx.larkBaseDraft.updateMany({
        where: {
          ...where,
          state: 'RUNNING',
          executionInvocationId: scope.invocationId,
        },
        data: { state, encryptedPlan: change.encryptedPlan },
      }));
    }
    if (count !== 1) return false;
    await tx.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        action: 'lark.base_structure_transition',
        metadata: {
          invocationId: scope.invocationId,
          transition: change.kind,
          state,
        },
      },
    });
    return true;
  });
}
