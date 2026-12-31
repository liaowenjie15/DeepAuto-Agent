import { createHash } from 'node:crypto';
import {
  type NativeWriteRequest,
  nativeWriteGrantsSchema,
  nativeWriteRequestSchema,
} from '@deepauto/contracts';
import { z } from 'zod';
import type { ExecutionRunIdentity } from './execution-scope';
import type {
  LarkToolOperation,
  LarkWriteConfirmation,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import {
  lockNativeRun,
  type NativeRunBinding,
  nativeUserGrant,
} from './lark-native';
import type { LarkTokenCipher } from './lark-token-cipher';

type Tx = Prisma.TransactionClient;
type Operation = LarkToolOperation & {
  nativeConfirmation: LarkWriteConfirmation | null;
};
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const prefix = 'native.v2:';
function denied(): never {
  throw new Error('NATIVE_WRITE_DENIED');
}

async function audit(
  tx: Tx,
  bound: NativeRunBinding,
  op: LarkToolOperation,
  event: string,
  extra: Prisma.InputJsonObject = {},
) {
  await tx.auditEvent.create({
    data: {
      workspaceId: bound.workspaceId,
      actorId: bound.actorId,
      jobId: bound.jobId,
      attemptId: op.nativeAttemptId,
      action: `lark.native.write_${event}`,
      metadata: {
        step: op.nativeStep,
        command: op.action.slice(prefix.length),
        risk: op.nativeRisk,
        identity: 'bot',
        count: op.nativeItems.length,
        ...extra,
      },
    },
  });
}

// 成员与 Job 锁由调用方持有。准入时的授权是上限，策略代次、本人读取授权和可见性必须仍然适用。
async function grantFor(
  tx: Tx,
  b: NativeRunBinding,
  resourceHash: string,
  command: string,
  receipt = false,
) {
  const { workspaceId, appId, tenantKey, state, message } = b;
  if (
    state.version !== 2 ||
    b.stopping ||
    state.deadlineAt.getTime() <= Date.now() + (receipt ? 0 : 5_000) ||
    (!receipt &&
      (state.stepsLeft < 1 || state.outputLeft < 1 || state.inputLeft < 1))
  )
    return null;
  const [current] = await tx.$queryRaw<{ nativeGrants: unknown }[]>`
    SELECT "nativeGrants" FROM "LarkOfficePolicy" WHERE "workspaceId"=${workspaceId}
    AND "appId"=${appId} AND "tenantKey"=${tenantKey} AND "nativeEnabled"
    AND "nativeVersion"=2 AND "nativeRevision"=${state.revision} FOR SHARE`;
  if (!current) return null;
  const chat = message.chatType === 'P2P' ? 'direct' : message.chatId;
  const approved = nativeWriteGrantsSchema
    .parse(state.grants)
    .find(
      (g) =>
        g.memberId === b.actorId &&
        g.chat === chat &&
        g.resourceHash === resourceHash &&
        g.commands.includes(command),
    );
  if (
    !approved ||
    !nativeWriteGrantsSchema
      .parse(current.nativeGrants)
      .some((g) => hash(g) === hash(approved)) ||
    (state.userRead && approved.visibility !== 'private') ||
    (state.privateOnly && chat !== 'direct')
  )
    return null;
  if (state.userRead && !(await nativeUserGrant(tx, b))) return null;
  return approved;
}

function cardContext(
  scope: { workspaceId: string; appId: string; tenantKey: string },
  chatId: string,
  cardId: string,
  openId: string,
) {
  return JSON.stringify([
    'native-write-v2',
    scope.workspaceId,
    scope.appId,
    scope.tenantKey,
    chatId,
    cardId,
    openId,
  ]);
}
function seal(
  b: NativeRunBinding,
  op: Operation,
  confirm: LarkWriteConfirmation,
) {
  return hash([
    b.conversationKey,
    b.actorId,
    b.state.workflowSha,
    b.state.revision,
    op.nativeAttemptId,
    op.operationKey,
    op.targetHash,
    op.payloadHash,
    op.nativeRisk,
    op.nativeItems,
    confirm.id,
    confirm.expiresAt,
  ]);
}
function matchesCard(
  b: NativeRunBinding,
  op: Operation,
  c: LarkWriteConfirmation,
) {
  return (
    c.nativeOperationId === op.id &&
    c.action === prefix + op.id &&
    c.actorId === b.actorId &&
    c.workspaceId === b.workspaceId &&
    c.tenantKey === b.tenantKey &&
    c.appId === b.appId &&
    c.conversationKey === b.conversationKey &&
    c.targetHash === op.targetHash &&
    c.payloadHash === op.payloadHash &&
    c.nativeCardId === b.message.codexCardMessageId &&
    b.message.codexCardDelivery === 'SENT' &&
    b.message.codexCardStage === 'RUNNING'
  );
}
function key(
  b: NativeRunBinding,
  r: NativeWriteRequest,
  occurrence = r.occurrence,
) {
  return hash([
    prefix,
    b.invocationId,
    r.command,
    r.targetHash,
    r.payloadHash,
    occurrence,
  ]);
}
function fingerprint(r: NativeWriteRequest) {
  return hash([
    r.attemptId,
    r.command,
    r.resourceHash,
    r.targetHash,
    r.payloadHash,
    r.risk,
    r.items,
    r.occurrence,
    r.yes,
  ]);
}

async function reject(
  tx: Tx,
  b: NativeRunBinding,
  op: Operation,
  reason: 'expired' | 'declined' | 'abandoned',
) {
  const now = new Date();
  const changed = await tx.larkToolOperation.updateMany({
    where: { id: op.id, state: 'CLAIMED', nativeIssuedAt: null },
    data: { state: 'REJECTED', finishedAt: now },
  });
  if (changed.count !== 1) denied();
  await tx.larkWriteConfirmation.updateMany({
    where: { nativeOperationId: op.id, consumedAt: null, invalidatedAt: null },
    data: { invalidatedAt: now },
  });
  await audit(tx, b, op, reason);
}

// 只接收 OIDC 对应的受信 Runner 摘要。完整命令、输入与原始回执均不经过控制面。
export async function nativeWrite(
  db: PrismaClient,
  run: ExecutionRunIdentity,
  executionId: string,
  request: NativeWriteRequest,
  cipher: LarkTokenCipher,
) {
  if (run.feishu?.native?.version !== 2) denied();
  const r = nativeWriteRequestSchema.parse(request);
  return db.$transaction(async (tx) => {
    const b = await lockNativeRun(
      tx,
      run,
      executionId,
      r.attemptId,
      r.action === 'write_finished' ? 'control' : 'action',
    );
    if (!b || b.state.version !== 2) denied();
    const operationKey = key(b, r);
    const op = await tx.larkToolOperation.findUnique({
      where: { operationKey },
      include: { nativeConfirmation: true },
    });
    if (
      op &&
      (op.invocationId !== b.invocationId ||
        op.nativeAttemptId !== r.attemptId ||
        op.action !== prefix + r.command ||
        op.nativeResourceHash !== r.resourceHash ||
        op.nativeRisk !== r.risk ||
        op.payloadHash !== r.payloadHash ||
        op.targetHash !== r.targetHash ||
        hash(op.nativeItems) !== hash(r.items) ||
        cipher.decrypt(op.snapshotEncrypted, operationKey) !== fingerprint(r))
    )
      denied();
    if (r.action === 'write_abandon' && !r.operationId) {
      if (!op || op.nativeIssuedAt) denied();
    } else if (r.action !== 'write_prepare' && (!op || op.id !== r.operationId))
      denied();
    if (r.action === 'write_finished') {
      if (!op?.nativeIssuedAt) denied();
      // 失去授权仍可登记原步骤，此时只确认收据，禁止再把结果交给模型。
      const receipt = (await grantFor(tx, b, r.resourceHash, r.command, true))
        ? ({ status: 'accepted' } as const)
        : ({ status: 'recorded' } as const);
      if (op.state !== 'CLAIMED') {
        if (op.state !== r.outcome || op.nativeElapsedMs !== r.elapsedMs)
          denied();
        return receipt;
      }
      // 取消、撤权后仍可登记已经领取的这一步，不得再签发任何身份。
      await tx.larkToolOperation.update({
        where: { id: op.id },
        data: {
          state: r.outcome,
          finishedAt: b.now,
          nativeElapsedMs: r.elapsedMs,
        },
      });
      await audit(tx, b, op, 'finished', {
        outcome: r.outcome,
        elapsedMs: r.elapsedMs,
      });
      return receipt;
    }
    if (r.action === 'write_abandon' && op?.state === 'CLAIMED') {
      if (!op.nativeIssuedAt) {
        await reject(tx, b, op, 'abandoned');
        return { status: 'rejected' } as const;
      }
      // 签发与网络超时可能交错，关闭时以数据库的发放事实为准。
      await tx.larkToolOperation.update({
        where: { id: op.id },
        data: { state: 'UNKNOWN', finishedAt: b.now },
      });
      await audit(tx, b, op, 'closed', { outcome: 'UNKNOWN' });
      return { status: 'unknown' } as const;
    }
    if (op && (op.state !== 'CLAIMED' || op.nativeIssuedAt))
      return {
        status:
          op.state === 'RETURNED'
            ? 'returned'
            : op.state === 'REJECTED'
              ? 'rejected'
              : 'unknown',
      } as const;
    const grant = await grantFor(tx, b, r.resourceHash, r.command);
    if (!grant) denied();
    if (!op) {
      if (r.action !== 'write_prepare') denied();
      const previous = await tx.larkToolOperation.findFirst({
        where: { invocationId: b.invocationId, nativeStep: { not: null } },
        orderBy: { nativeStep: 'desc' },
      });
      // 逐步串行。未知、拒绝、超时或尚在等待的步骤不允许换参数或编号重做。
      if (previous && previous.state !== 'RETURNED') denied();
      if (
        r.occurrence > 1 &&
        !(await tx.larkToolOperation.findFirst({
          where: {
            operationKey: key(b, r, r.occurrence - 1),
            nativeAttemptId: r.attemptId,
            state: 'RETURNED',
          },
        }))
      )
        denied();
      const step = previous ? (previous.nativeStep ?? denied()) + 1 : 1;
      const exception =
        r.occurrence === 1 &&
        r.yes &&
        ['base +form-submit', 'base +field-update'].includes(r.command) &&
        grant.approved?.includes(
          hash([r.command, r.targetHash, r.payloadHash]),
        );
      const confirm =
        r.occurrence > 1 || (r.risk === 'high-risk-write' && !exception);
      const cardId = b.message.codexCardMessageId;
      if (
        confirm &&
        (b.message.codexCardDelivery === 'PENDING' ||
          b.message.codexCardDelivery === 'CLAIMED' ||
          (b.message.codexCardDelivery === 'SENT' &&
            b.message.codexCardStage === 'QUEUED'))
      )
        return { status: 'card_pending' } as const;
      if (
        confirm &&
        (!cardId ||
          b.message.codexCardDelivery !== 'SENT' ||
          b.message.codexCardStage !== 'RUNNING')
      )
        denied();
      const created = await tx.larkToolOperation.create({
        data: {
          invocationId: b.invocationId,
          operationKey,
          action: prefix + r.command,
          targetHash: r.targetHash,
          payloadHash: r.payloadHash,
          snapshotEncrypted: cipher.encrypt(fingerprint(r), operationKey),
          nativeStep: step,
          nativeAttemptId: r.attemptId,
          nativeRisk: r.risk,
          nativeResourceHash: r.resourceHash,
          nativeItems: r.items,
        },
      });
      await audit(tx, b, created, 'prepared', {
        confirm,
        occurrence: r.occurrence,
      });
      if (!confirm)
        return { status: 'ready', operationId: created.id } as const;
      if (!cardId) denied();
      const expiresAt = new Date(
        Math.min(b.state.deadlineAt.getTime() - 5000, Date.now() + 90_000),
      );
      const confirmation = await tx.larkWriteConfirmation.create({
        data: {
          workspaceId: b.workspaceId,
          actorId: b.actorId,
          appId: b.appId,
          tenantKey: b.tenantKey,
          conversationKey: b.conversationKey,
          action: prefix + created.id,
          targetHash: r.targetHash,
          payloadHash: r.payloadHash,
          expiresAt,
          nativeOperationId: created.id,
          nativeCardId: cardId,
        },
      });
      const context = cardContext(
        b,
        b.message.chatId,
        cardId,
        b.expectedOpenId,
      );
      const proof = seal(
        b,
        { ...created, nativeConfirmation: confirmation },
        confirmation,
      );
      const ticket = (approve: boolean) =>
        cipher.encrypt(
          JSON.stringify({ id: created.id, approve, proof }),
          context,
        );
      return {
        status: 'confirm',
        operationId: created.id,
        cardId,
        label: grant.label,
        visibility: grant.visibility,
        expiresAt: expiresAt.getTime(),
        approve: ticket(true),
        decline: ticket(false),
      } as const;
    }
    const c = op.nativeConfirmation;
    if (c) {
      if (!matchesCard(b, op, c)) denied();
      if (c.invalidatedAt || c.expiresAt.getTime() <= Date.now()) {
        await reject(tx, b, op, 'expired');
        return { status: 'rejected' } as const;
      }
      if (!c.consumedAt)
        return { status: 'waiting', operationId: op.id } as const;
    }
    if (r.action !== 'write_issue')
      return { status: 'ready', operationId: op.id } as const;
    // 从此刻起，进程丢失意味着可能已出站。绝不因未收到响应再次发放。
    const claimed = await tx.larkToolOperation.updateMany({
      where: { id: op.id, state: 'CLAIMED', nativeIssuedAt: null },
      data: { nativeIssuedAt: b.now },
    });
    if (claimed.count !== 1) denied();
    await tx.larkNativeRun.update({
      where: { messageId: b.message.id },
      data: { stepsLeft: { decrement: 1 } },
    });
    await audit(tx, b, op, 'issued');
    return {
      status: 'issued',
      appId: b.appId,
      operationKey,
      deadline: b.state.deadlineAt.getTime(),
    } as const;
  });
}

const decision = z.strictObject({
  id: z.string().min(1).max(128),
  approve: z.boolean(),
  proof: z.string().length(64),
});
export async function acceptNativeWriteClick(
  db: PrismaClient,
  scope: {
    workspaceId: string;
    appId: string;
    tenantKey: string;
    allowedGroupChatIds: readonly string[];
  },
  click: {
    messageId: string;
    chatId: string;
    ticket: string;
    invocation: {
      providerActorId: string;
      sourceEventId: string;
      receivedAt: string;
      conversationKey: string;
    };
    cipher: LarkTokenCipher;
    canAccept(): boolean;
  },
) {
  const a = click.invocation;
  if (!a.sourceEventId.startsWith('card:') || !click.canAccept())
    return 'denied';
  let choice: z.infer<typeof decision>;
  try {
    choice = decision.parse(
      JSON.parse(
        click.cipher.decrypt(
          click.ticket,
          cardContext(scope, click.chatId, click.messageId, a.providerActorId),
        ),
      ),
    );
  } catch {
    return 'denied';
  }
  return db.$transaction(async (tx) => {
    const record = await tx.larkToolOperation.findFirst({
      where: {
        id: choice.id,
        nativeStep: { not: null },
        invocation: {
          workspaceId: scope.workspaceId,
          larkMessage: {
            appId: scope.appId,
            tenantKey: scope.tenantKey,
            senderOpenId: a.providerActorId,
            chatId: click.chatId,
            codexCardMessageId: click.messageId,
          },
        },
      },
      select: {
        nativeAttemptId: true,
        nativeAttempt: {
          select: {
            execution: {
              select: {
                id: true,
                externalRunId: true,
                externalRunAttempt: true,
              },
            },
          },
        },
        invocation: {
          select: {
            larkMessage: {
              select: { nativeRun: { select: { workflowSha: true } } },
            },
          },
        },
      },
    });
    const e = record?.nativeAttempt?.execution;
    const sha = record?.invocation.larkMessage?.nativeRun?.workflowSha;
    if (
      !e?.externalRunId ||
      !e.externalRunAttempt ||
      !sha ||
      !record?.nativeAttemptId
    )
      return 'denied';
    const b = await lockNativeRun(
      tx,
      {
        externalRunId: e.externalRunId,
        externalRunAttempt: e.externalRunAttempt,
        feishu: {
          workspaceId: scope.workspaceId,
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          native: {
            version: 2,
            workflowSha: sha,
            allowedGroupChatIds: scope.allowedGroupChatIds,
          },
        },
      },
      e.id,
      record.nativeAttemptId,
      'action',
    );
    if (!b || b.expectedOpenId !== a.providerActorId) return 'denied';
    const op = await tx.larkToolOperation.findFirst({
      where: {
        id: choice.id,
        invocationId: b.invocationId,
        nativeAttemptId: record.nativeAttemptId,
      },
      include: { nativeConfirmation: true },
    });
    const c = op?.nativeConfirmation;
    if (
      !op?.nativeResourceHash ||
      !c ||
      !matchesCard(b, op, c) ||
      seal(b, op, c) !== choice.proof
    )
      return 'denied';
    if (
      c.consumedAt ||
      c.invalidatedAt ||
      op.state !== 'CLAIMED' ||
      op.nativeIssuedAt
    )
      return 'duplicate';
    if (c.expiresAt <= b.now) {
      await reject(tx, b, op, 'expired');
      return 'expired';
    }
    const grant = await grantFor(
      tx,
      b,
      op.nativeResourceHash,
      op.action.slice(prefix.length),
    );
    if (!grant || !click.canAccept()) return 'denied';
    const invocation = await tx.invocation.create({
      data: {
        source: 'FEISHU',
        anchor: 'MESSAGE',
        sourceEventId: a.sourceEventId,
        conversationKey: a.conversationKey,
        actorId: b.actorId,
        workspaceId: b.workspaceId,
        instruction: choice.approve
          ? 'Approve native write'
          : 'Decline native write',
        receivedAt: new Date(a.receivedAt),
      },
    });
    const changed = await tx.larkWriteConfirmation.updateMany({
      where: {
        id: c.id,
        consumedAt: null,
        invalidatedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: choice.approve ? { consumedAt: b.now } : { invalidatedAt: b.now },
    });
    if (changed.count !== 1) denied();
    if (!choice.approve) await reject(tx, b, op, 'declined');
    await audit(tx, b, op, 'decision', {
      decision: choice.approve,
      invocationId: invocation.id,
    });
    if (!click.canAccept()) denied();
    return choice.approve ? 'approved' : 'declined';
  });
}
