import {
  codexFeishuPilotTextSchema,
  type LarkOfficePilot,
} from '@deepauto/contracts';
import {
  createOrGetLarkMessage,
  LarkMessageAdmissionRejected,
  type PrismaClient,
} from '@deepauto/db';
import { officePolicyHash } from './lark-office-operations';

type AuthorizedMessage = Pick<
  Parameters<typeof createOrGetLarkMessage>[1],
  'authorized' | 'anchor' | 'senderOpenId' | 'chatType'
>;

export type AdmittedFeishuCodex = AuthorizedMessage & {
  idempotencyKey: string;
  kind: 'office';
  officePolicyHash: string;
  officePilot: LarkOfficePilot;
};

function matchesOfficeBinding(input: AdmittedFeishuCodex) {
  const pilot = input.officePilot;
  const request = pilot?.requests.find(
    ({ text }) => text === input.authorized.instruction,
  );
  return (
    !!request &&
    pilot.memberId === input.authorized.actorId &&
    (input.chatType === 'p2p' ||
      (input.chatType === 'group' &&
        input.anchor.chatId === pilot.groupChatId &&
        !(request.operation === 'read' && request.identity === 'user'))) &&
    input.officePolicyHash === officePolicyHash(pilot, request)
  );
}

// 只有绑定了操作和策略的办公试点可在入站时直接入队。普通问答由 Worker 分诊。
export async function admitFeishuCodex(
  prisma: PrismaClient,
  input: AdmittedFeishuCodex,
  persist: typeof createOrGetLarkMessage = createOrGetLarkMessage,
) {
  const { authorized, anchor, senderOpenId, chatType, idempotencyKey } = input;
  if (
    authorized.source !== 'feishu' ||
    authorized.anchor !== 'message' ||
    !codexFeishuPilotTextSchema.safeParse(authorized.instruction).success ||
    !idempotencyKey ||
    input.kind !== 'office' ||
    !matchesOfficeBinding(input)
  )
    throw new LarkMessageAdmissionRejected('INVALID_FEISHU_CODEX_ADMISSION');

  try {
    const { created, kind, jobId } = await persist(prisma, {
      authorized,
      anchor,
      senderOpenId,
      chatType,
      codexFeishu: { idempotencyKey, officePolicyHash: input.officePolicyHash },
    });
    return { created, kind, jobId };
  } catch (error) {
    if (error instanceof LarkMessageAdmissionRejected)
      throw new LarkMessageAdmissionRejected('INVALID_FEISHU_CODEX_ADMISSION');
    throw new Error('FEISHU_CODEX_ADMISSION_FAILED');
  }
}
