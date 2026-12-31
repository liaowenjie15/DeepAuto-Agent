import { createHash } from 'node:crypto';
import {
  isLarkOfficeDocumentUrl,
  larkOfficeDocumentUrl,
  officeResourceToken,
} from '@deepauto/contracts';
import { z } from 'zod';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import type { LarkTokenCipher } from './lark-token-cipher';

type LarkWriteConfirmationClient = Pick<
  PrismaClient,
  'invocation' | 'workspaceMember' | 'larkWriteConfirmation' | 'auditEvent'
>;

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

type LarkWriteConfirmationInput = {
  invocationId: string;
  workspaceId: string;
  actorId: string;
  conversationKey: string;
  appId: string;
  tenantKey: string;
  action: string;
  target: string;
  payload: unknown;
};

async function hasAuthorizedLarkWriteInvocation(
  prisma: LarkWriteConfirmationClient,
  input: LarkWriteConfirmationInput,
): Promise<boolean> {
  const invocation = await prisma.invocation.findFirst({
    where: {
      id: input.invocationId,
      source: 'FEISHU',
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      conversationKey: input.conversationKey,
      larkMessage: {
        appId: input.appId,
        tenantKey: input.tenantKey,
        processingState: 'CLAIMED',
      },
    },
    select: { id: true },
  });
  if (!invocation) return false;
  const member = await prisma.workspaceMember.findFirst({
    where: {
      id: input.actorId,
      workspaceId: input.workspaceId,
      active: true,
      role: { in: ['OPERATOR', 'ADMIN'] },
    },
    select: { id: true },
  });
  return Boolean(member);
}

function confirmationKey(input: LarkWriteConfirmationInput) {
  return {
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    appId: input.appId,
    tenantKey: input.tenantKey,
    conversationKey: input.conversationKey,
    action: input.action,
    targetHash: digest(input.target),
    nativeOperationId: null,
    payloadHash: digest(JSON.stringify(input.payload)),
  };
}

export async function requestLarkWriteConfirmation(
  prisma: PrismaClient,
  input: LarkWriteConfirmationInput,
): Promise<{ expiresAt: Date } | null> {
  const key = confirmationKey(input);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60_000);
  try {
    return await prisma.$transaction(async (transaction) => {
      if (!(await hasAuthorizedLarkWriteInvocation(transaction, input)))
        return null;

      await transaction.larkWriteConfirmation.updateMany({
        where: {
          ...key,
          consumedAt: null,
          invalidatedAt: null,
          expiresAt: { lte: now },
        },
        data: { invalidatedAt: now },
      });
      const existing = await transaction.larkWriteConfirmation.findFirst({
        where: {
          ...key,
          consumedAt: null,
          invalidatedAt: null,
          expiresAt: { gt: now },
        },
        select: { expiresAt: true },
      });
      if (existing) return existing;

      const confirmation = await transaction.larkWriteConfirmation.create({
        data: { ...key, expiresAt },
        select: { id: true },
      });
      await transaction.auditEvent.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          action: 'lark.write_confirmation_requested',
          metadata: {
            confirmationId: confirmation.id,
            action: input.action,
            targetHash: key.targetHash,
            payloadHash: key.payloadHash,
          },
        },
      });
      return { expiresAt };
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;

    return prisma.$transaction(async (transaction) => {
      if (!(await hasAuthorizedLarkWriteInvocation(transaction, input)))
        return null;
      return transaction.larkWriteConfirmation.findFirst({
        where: {
          ...key,
          consumedAt: null,
          invalidatedAt: null,
          expiresAt: { gt: now },
        },
        select: { expiresAt: true },
      });
    });
  }
}

export async function consumeLarkWriteConfirmation(
  prisma: PrismaClient,
  input: LarkWriteConfirmationInput,
): Promise<boolean> {
  const key = confirmationKey(input);
  const now = new Date();
  return prisma.$transaction(async (transaction) => {
    if (!(await hasAuthorizedLarkWriteInvocation(transaction, input)))
      return false;
    const confirmation = await transaction.larkWriteConfirmation.findFirst({
      where: {
        ...key,
        consumedAt: null,
        invalidatedAt: null,
        expiresAt: { gt: now },
      },
      select: { id: true },
    });
    if (!confirmation) return false;
    const consumed = await transaction.larkWriteConfirmation.updateMany({
      where: {
        id: confirmation.id,
        consumedAt: null,
        invalidatedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
    if (consumed.count !== 1) return false;
    await transaction.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        action: 'lark.write_confirmation_consumed',
        metadata: {
          confirmationId: confirmation.id,
          action: input.action,
          targetHash: key.targetHash,
          payloadHash: key.payloadHash,
        },
      },
    });
    return true;
  });
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

const officeTransferAction = 'office.doc.transfer';

export const officeTransferOptions = {
  need_notification: true,
  remove_old_owner: false,
  old_owner_perm: 'full_access',
  stay_put: true,
} as const;

type OfficeTransferScope = {
  workspaceId: string;
  actorId: string;
  conversationKey: string;
  appId: string;
  tenantKey: string;
  chatId: string;
  senderOpenId: string;
};

type OfficeTransfer = {
  documentId: string;
  url: string;
  folderToken: string;
  recipient: string;
  code: string;
};

function officeTransferHashes(transfer: OfficeTransfer) {
  return {
    officeCodeHash: digest(transfer.code),
    targetHash: digest(transfer.documentId),
    payloadHash: digest(
      JSON.stringify([
        transfer.folderToken,
        transfer.recipient,
        officeTransferOptions,
      ]),
    ),
  };
}

export async function recordLarkOfficeConfirmation(
  transaction: Prisma.TransactionClient,
  input: OfficeTransferScope &
    OfficeTransfer & {
      invocationId: string;
      operationId: string;
      expiresAt: Date;
    },
) {
  const confirmed = await transaction.larkWriteConfirmation.create({
    data: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      conversationKey: input.conversationKey,
      appId: input.appId,
      tenantKey: input.tenantKey,
      action: officeTransferAction,
      ...officeTransferHashes(input),
      expiresAt: input.expiresAt,
      officeOperationId: input.operationId,
    },
    select: { id: true },
  });
  await transaction.auditEvent.create({
    data: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      action: 'lark.office_transfer_requested',
      metadata: {
        confirmationId: confirmed.id,
        operationId: input.operationId,
        invocationId: input.invocationId,
      },
    },
  });
}

function officeTransferWhere(scope: OfficeTransferScope) {
  return {
    workspaceId: scope.workspaceId,
    actorId: scope.actorId,
    conversationKey: scope.conversationKey,
    appId: scope.appId,
    tenantKey: scope.tenantKey,
    action: officeTransferAction,
    officeOperation: {
      is: {
        action: 'office.doc.create',
        state: 'SUCCEEDED',
        invocation: {
          workspaceId: scope.workspaceId,
          actorId: scope.actorId,
          conversationKey: scope.conversationKey,
          source: 'FEISHU',
          larkMessage: {
            kind: 'CODEX_FEISHU_OFFICE',
            appId: scope.appId,
            tenantKey: scope.tenantKey,
            chatId: scope.chatId,
            senderOpenId: scope.senderOpenId,
          },
        },
      },
    },
    member: {
      is: {
        active: true,
        larkOpenId: scope.senderOpenId,
        role: { in: ['OPERATOR', 'ADMIN'] },
      },
    },
  } satisfies Prisma.LarkWriteConfirmationWhereInput;
}

const officeTransferSchema = z.object({
  documentId: officeResourceToken,
  url: larkOfficeDocumentUrl,
  folderToken: officeResourceToken,
  recipient: z.string().regex(/^ou_[A-Za-z0-9]+$/),
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export async function getLarkOfficeTransfer(
  prisma: PrismaClient,
  scope: OfficeTransferScope,
  code: string,
  cipher: LarkTokenCipher,
  allowRecovery = false,
) {
  const presentedHash = digest(code);
  const record = await prisma.larkWriteConfirmation.findFirst({
    where: {
      ...officeTransferWhere(scope),
      ...(allowRecovery
        ? {
            OR: [
              { officeCodeHash: presentedHash },
              { officePreviousCodeHash: presentedHash },
            ],
          }
        : { officeCodeHash: presentedHash }),
      invalidatedAt: null,
    },
    select: {
      id: true,
      targetHash: true,
      payloadHash: true,
      officeCodeHash: true,
      officePreviousCodeHash: true,
      expiresAt: true,
      consumedAt: true,
      officeOutcome: true,
      officeOperation: {
        select: {
          invocationId: true,
          providerResultEncrypted: true,
          invocation: {
            select: {
              instruction: true,
              larkMessage: { select: { contextSource: true } },
            },
          },
        },
      },
    },
  });
  const operation = record?.officeOperation;
  if (!record || !operation?.providerResultEncrypted) return null;
  const transfer = officeTransferSchema.parse(
    JSON.parse(
      cipher.decrypt(
        operation.providerResultEncrypted,
        `lark-operation-result:${scope.workspaceId}:${operation.invocationId}`,
      ),
    ),
  );
  const hashes = officeTransferHashes(transfer);
  const recovered =
    allowRecovery && record.officePreviousCodeHash === presentedHash;
  if (
    (!recovered && transfer.code !== code) ||
    hashes.officeCodeHash !== record.officeCodeHash ||
    transfer.recipient !== scope.senderOpenId ||
    !isLarkOfficeDocumentUrl(transfer.url, transfer.documentId) ||
    hashes.targetHash !== record.targetHash ||
    hashes.payloadHash !== record.payloadHash
  )
    return null;
  return {
    id: record.id,
    recovered,
    transfer,
    expiresAt: record.expiresAt,
    consumedAt: record.consumedAt,
    outcome: record.officeOutcome,
    instruction: operation.invocation.instruction,
    policyHash: operation.invocation.larkMessage?.contextSource,
  };
}

export async function claimLarkOfficeTransfer(
  prisma: PrismaClient,
  scope: OfficeTransferScope,
  id: string,
  transfer: OfficeTransfer,
) {
  const now = new Date();
  return prisma.$transaction(async (transaction) => {
    const claim = await transaction.larkWriteConfirmation.updateMany({
      where: {
        ...officeTransferWhere(scope),
        ...officeTransferHashes(transfer),
        id,
        consumedAt: null,
        invalidatedAt: null,
        expiresAt: { gt: now },
        officeOutcome: null,
      },
      data: { consumedAt: now, officeOutcome: 'CLAIMED' },
    });
    if (claim.count !== 1) return false;
    await transaction.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        action: 'lark.office_transfer_claimed',
        metadata: { confirmationId: id },
      },
    });
    return true;
  });
}

export async function finishLarkOfficeTransfer(
  prisma: PrismaClient,
  scope: OfficeTransferScope,
  id: string,
  state: 'SUCCEEDED' | 'UNKNOWN' | 'REJECTED',
) {
  await prisma.$transaction(async (transaction) => {
    const update = await transaction.larkWriteConfirmation.updateMany({
      where: {
        id,
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        conversationKey: scope.conversationKey,
        action: officeTransferAction,
        officeOutcome: 'CLAIMED',
      },
      data: { officeOutcome: state },
    });
    if (update.count !== 1)
      throw new Error('Office transfer claim unavailable');
    await transaction.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        action: 'lark.office_transfer_finished',
        metadata: { confirmationId: id, state },
      },
    });
  });
}

export async function readLarkOfficeWriteReply(
  prisma: PrismaClient,
  input: {
    invocationId: string;
    workspaceId: string;
    appId: string;
    tenantKey: string;
    cipher: LarkTokenCipher;
  },
) {
  const operation = await prisma.larkToolOperation.findFirst({
    where: {
      invocationId: input.invocationId,
      action: { in: ['office.doc.create', 'base.field.create'] },
      invocation: {
        workspaceId: input.workspaceId,
        larkMessage: {
          appId: input.appId,
          tenantKey: input.tenantKey,
          kind: 'CODEX_FEISHU_OFFICE',
        },
      },
    },
    select: {
      action: true,
      state: true,
      providerResultEncrypted: true,
      officeConfirmation: {
        select: { expiresAt: true, consumedAt: true, officeOutcome: true },
      },
    },
  });
  if (!operation) return null;
  if (operation.state === 'REJECTED')
    return '飞书拒绝了本次办公写入，请核对应用权限。';
  const result: unknown = operation.providerResultEncrypted
    ? JSON.parse(
        input.cipher.decrypt(
          operation.providerResultEncrypted,
          `lark-operation-result:${input.workspaceId}:${input.invocationId}`,
        ),
      )
    : undefined;
  if (operation.state !== 'SUCCEEDED') {
    if (operation.action === 'office.doc.create') {
      const document = z
        .object({ documentId: officeResourceToken })
        .safeParse(result);
      const target = document.success
        ? `文档 ID ${document.data.documentId}`
        : '试点目录';
      return `文档创建结果待核对。请核对${target}，避免重复创建。`;
    }
    const field = z
      .object({ name: z.string(), observedFieldId: z.string() })
      .safeParse(result);
    return field.success
      ? `试点表已读到同名文本字段「${field.data.name}」（${field.data.observedFieldId}），创建回执待核对。`
      : '字段写入结果待核对。请查看试点 Base 表结构。';
  }
  if (operation.action === 'base.field.create') {
    const field = z
      .object({
        name: z.string(),
        fieldId: z.string(),
        type: z.literal('text'),
      })
      .parse(result);
    return `已新增并核对文本字段「${field.name}」（${field.fieldId}）。`;
  }
  const document = officeTransferSchema.parse(result);
  if (!isLarkOfficeDocumentUrl(document.url, document.documentId))
    throw new Error('Invalid office document URL');
  const confirmation = operation.officeConfirmation;
  if (confirmation?.consumedAt)
    return confirmation.officeOutcome === 'SUCCEEDED'
      ? `文档已创建，所有权已转给发起人，Bot 保留完整访问权限。\n${document.url}`
      : `文档已创建，所有权转让状态请以转让回执为准。\n${document.url}`;
  if (!confirmation)
    return `文档已创建，所有权确认记录不可用。\n${document.url}`;
  if (confirmation.expiresAt <= new Date())
    return `文档已创建，转让确认已过期。\n${document.url}\n请由原发起人在原会话发送 /office-reconfirm ${document.code}。`;
  return `文档已创建\n${document.url}\n接收人：本次请求的发起人。转让后 Bot 保留完整访问权限。\n请由发起人在原会话发送 /office-confirm ${document.code}\n有效期至 ${confirmation.expiresAt.toISOString()}。`;
}

export async function renewLarkOfficeTransfer(
  prisma: PrismaClient,
  scope: OfficeTransferScope,
  record: NonNullable<Awaited<ReturnType<typeof getLarkOfficeTransfer>>>,
  code: string,
  presentedCode: string,
  cipher: LarkTokenCipher,
) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 60_000);
  return prisma.$transaction(async (transaction) => {
    const where = {
      ...officeTransferWhere(scope),
      ...officeTransferHashes(record.transfer),
      id: record.id,
      invalidatedAt: null,
      OR: [
        { officeOutcome: 'REJECTED' as const, consumedAt: { not: null } },
        { officeOutcome: null, consumedAt: null, expiresAt: { lte: now } },
      ],
    };
    const current = await transaction.larkWriteConfirmation.findFirst({
      where,
      select: { officeOperation: { select: { id: true, invocationId: true } } },
    });
    const operation = current?.officeOperation;
    if (!operation) return false;
    const updated = await transaction.larkWriteConfirmation.updateMany({
      where,
      data: {
        officeCodeHash: digest(code),
        officePreviousCodeHash: digest(presentedCode),
        officeOutcome: null,
        consumedAt: null,
        expiresAt,
      },
    });
    if (updated.count !== 1) return false;
    await transaction.larkToolOperation.update({
      where: { id: operation.id },
      data: {
        providerResultEncrypted: cipher.encrypt(
          JSON.stringify({ ...record.transfer, code }),
          `lark-operation-result:${scope.workspaceId}:${operation.invocationId}`,
        ),
      },
    });
    await transaction.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        action: 'lark.office_transfer_renewed',
        metadata: { confirmationId: record.id, operationId: operation.id },
      },
    });
    return true;
  });
}
