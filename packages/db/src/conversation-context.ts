import { createHash } from 'node:crypto';
import {
  type ConversationPlanDraft,
  type ConversationWorkState,
  classifyConversationSource,
  classifyWorkConstraints,
  conversationPlanDraftSchema,
  conversationPolicyVersion,
  conversationWorkStateSchema,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import type { LarkTokenCipher } from './lark-token-cipher';

export type ConversationScope = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
  actorId: string;
  senderOpenId: string;
  conversationKey: string;
};
export type ConversationConfiguration = {
  enabled: boolean;
  repositoryId: string;
  repository: string;
  baseRef: string;
  planTtlMs: number;
  cipher: LarkTokenCipher;
  allowedGroupChatIds: readonly string[];
  readBase(): Promise<{ repositoryId: string; ref: string; sha: string }>;
};
export function conversationScopeWhere(scope: ConversationScope) {
  return {
    workspaceId: scope.workspaceId,
    appId: scope.appId,
    tenantKey: scope.tenantKey,
    actorId: scope.actorId,
    conversationKey: scope.conversationKey,
  };
}
export function conversationAAD(
  scope: ConversationScope,
  kind: string,
  version: number,
) {
  return JSON.stringify([
    'conversation-plan.v1',
    ...Object.values(conversationScopeWhere(scope)),
    scope.senderOpenId,
    kind,
    version,
  ]);
}
export function conversationHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function assertConversationConfiguration(
  config: ConversationConfiguration,
) {
  if (
    config.baseRef !== 'main' ||
    !Number.isInteger(config.planTtlMs) ||
    config.planTtlMs < 60_000 ||
    config.planTtlMs > 60 * 60_000
  ) {
    throw new Error('Conversation configuration is invalid');
  }
}

export async function authorizeConversationMessage(
  tx: Prisma.TransactionClient,
  scope: ConversationScope,
  invocationId: string,
  kind: 'CHAT' | 'TASK_CONTROL',
  config: ConversationConfiguration,
) {
  const members = await tx.$queryRaw<
    Array<{
      role: 'MEMBER' | 'OPERATOR' | 'ADMIN';
      githubUserId: string | null;
    }>
  >`
    SELECT "role", "githubUserId" FROM "WorkspaceMember"
    WHERE "id" = ${scope.actorId} AND "workspaceId" = ${scope.workspaceId}
      AND "larkOpenId" = ${scope.senderOpenId} AND "active" = true FOR UPDATE
  `;
  const member = members[0];
  if (!member) return null;
  const message = await tx.larkMessage.findFirst({
    where: {
      invocationId,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      senderOpenId: scope.senderOpenId,
      kind: kind === 'CHAT' ? { in: ['CHAT', 'CONVERSATION'] } : 'PLAN_CONTROL',
      processingState: 'CLAIMED',
      invocation: {
        source: 'FEISHU',
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        conversationKey: scope.conversationKey,
      },
    },
    select: {
      id: true,
      chatType: true,
      chatId: true,
      contextSource: true,
      invocation: { select: { instruction: true } },
    },
  });
  if (
    !message ||
    (message.chatType === 'GROUP' &&
      !config.allowedGroupChatIds.includes(message.chatId))
  )
    return null;
  return { member, message };
}

export type ConversationTurn = {
  contextId: string;
  version: number;
  state: ConversationWorkState;
  previousPlan?: ConversationPlanDraft;
};

export async function beginConversationTurn(
  prisma: PrismaClient,
  config: ConversationConfiguration,
  scope: ConversationScope,
  invocationId: string,
): Promise<ConversationTurn | null> {
  if (!config.enabled) return null;
  assertConversationConfiguration(config);
  return prisma.$transaction(async (tx) => {
    const authorized = await authorizeConversationMessage(
      tx,
      scope,
      invocationId,
      'CHAT',
      config,
    );
    if (
      !authorized ||
      classifyConversationSource(authorized.message.invocation.instruction) !==
        'WORK_STATE'
    )
      return null;
    if (
      !(await tx.workspaceRepository.findFirst({
        where: {
          workspaceId: scope.workspaceId,
          providerRepositoryId: config.repositoryId,
          enabled: true,
        },
        select: { id: true },
      }))
    )
      return null;
    const instruction = authorized.message.invocation.instruction;
    if (new TextEncoder().encode(instruction).byteLength > 8_000)
      throw new Error('Conversation input exceeds budget');
    const where = conversationScopeWhere(scope);
    let context = await tx.conversationContext.findUnique({
      where: { workspaceId_appId_tenantKey_actorId_conversationKey: where },
    });
    if (
      context &&
      (context.senderOpenId !== scope.senderOpenId ||
        context.policyVersion !== conversationPolicyVersion)
    )
      return null;
    const previousState = context
      ? conversationWorkStateSchema.parse(
          JSON.parse(
            config.cipher.decrypt(
              context.stateEncrypted,
              conversationAAD(scope, 'state', context.version),
            ),
          ),
        )
      : {
          schemaVersion: 1 as const,
          constraints: [],
          analysisOnly: true,
          exclusions: [],
        };
    let previousPlan: ConversationPlanDraft | undefined;
    if (context) {
      const previous = await tx.conversationPlan.findFirst({
        where: {
          contextId: context.id,
          version: context.version,
          state: 'AWAITING_EXECUTION',
          source: 'WORK_STATE',
          policyVersion: conversationPolicyVersion,
          expiresAt: { gt: new Date() },
        },
      });
      if (previous)
        previousPlan = conversationPlanDraftSchema.parse(
          JSON.parse(
            config.cipher.decrypt(
              previous.contentEncrypted,
              conversationAAD(scope, 'plan', previous.version),
            ),
          ),
        );
      await tx.conversationPlan.updateMany({
        where: { contextId: context.id, state: 'AWAITING_EXECUTION' },
        data: { state: 'INVALIDATED' },
      });
    }
    const state = conversationWorkStateSchema.parse({
      schemaVersion: 1,
      constraints: [
        ...new Set([
          ...previousState.constraints,
          ...classifyWorkConstraints(instruction),
        ]),
      ],
      analysisOnly: true,
      exclusions: previousState.exclusions,
    });
    const version = (context?.version ?? 0) + 1;
    context = context
      ? await tx.conversationContext.update({
          where: { id: context.id },
          data: {
            version,
            phase: 'DISCUSSING',
            stateEncrypted: config.cipher.encrypt(
              JSON.stringify(state),
              conversationAAD(scope, 'state', version),
            ),
          },
        })
      : await tx.conversationContext.create({
          data: {
            ...where,
            senderOpenId: scope.senderOpenId,
            policyVersion: conversationPolicyVersion,
            version,
            stateEncrypted: config.cipher.encrypt(
              JSON.stringify(state),
              conversationAAD(scope, 'state', version),
            ),
          },
        });
    await tx.larkMessage.update({
      where: { id: authorized.message.id },
      data: { contextSource: 'WORK_STATE' },
    });
    return { contextId: context.id, version, state, previousPlan };
  });
}

// Taint is persisted before any resource result is obtained. Only provenance is
// stored; neither a result nor its derived model reply becomes working memory.
export async function markConversationResourceBound(
  prisma: PrismaClient,
  config: ConversationConfiguration,
  scope: ConversationScope,
  invocationId: string,
) {
  if (!config.enabled) return;
  await prisma.$transaction(async (tx) => {
    const authorized = await authorizeConversationMessage(
      tx,
      scope,
      invocationId,
      'CHAT',
      config,
    );
    if (!authorized) throw new Error('Conversation identity unavailable');
    await tx.larkMessage.update({
      where: { id: authorized.message.id },
      data: { contextSource: 'RESOURCE_BOUND' },
    });
  });
}

export async function suspendUnclassifiedConversation(
  prisma: PrismaClient,
  config: ConversationConfiguration,
  scope: ConversationScope,
  invocationId: string,
): Promise<boolean> {
  if (!config.enabled) return false;
  return prisma.$transaction(async (tx) => {
    const authorized = await authorizeConversationMessage(
      tx,
      scope,
      invocationId,
      'CHAT',
      config,
    );
    if (!authorized) return false;
    const context = await tx.conversationContext.findUnique({
      where: {
        workspaceId_appId_tenantKey_actorId_conversationKey:
          conversationScopeWhere(scope),
      },
    });
    if (
      !context ||
      context.senderOpenId !== scope.senderOpenId ||
      context.policyVersion !== conversationPolicyVersion
    )
      return false;
    const state = conversationWorkStateSchema.parse(
      JSON.parse(
        config.cipher.decrypt(
          context.stateEncrypted,
          conversationAAD(scope, 'state', context.version),
        ),
      ),
    );
    await tx.conversationPlan.updateMany({
      where: { contextId: context.id, state: 'AWAITING_EXECUTION' },
      data: { state: 'INVALIDATED' },
    });
    await tx.conversationContext.update({
      where: { id: context.id },
      data: {
        version: { increment: 1 },
        phase: 'DISCUSSING',
        stateEncrypted: config.cipher.encrypt(
          JSON.stringify(state),
          conversationAAD(scope, 'state', context.version + 1),
        ),
      },
    });
    return true;
  });
}

export async function markConversationConfirmationHint(
  prisma: PrismaClient,
  config: ConversationConfiguration,
  scope: ConversationScope,
  invocationId: string,
) {
  await prisma.$transaction(async (tx) => {
    const authorized = await authorizeConversationMessage(
      tx,
      scope,
      invocationId,
      'CHAT',
      config,
    );
    if (
      !authorized ||
      !/^(?:执行吧|按方案做|按方案执行|开始执行|继续执行|execute|go ahead)[。！!\s]*$/i.test(
        authorized.message.invocation.instruction.trim(),
      )
    ) {
      throw new Error('Conversation confirmation hint unavailable');
    }
    await tx.larkMessage.update({
      where: { id: authorized.message.id },
      data: { contextSource: 'CONFIRMATION_HINT' },
    });
  });
}
