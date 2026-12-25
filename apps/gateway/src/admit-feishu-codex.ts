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
} & (
    | { kind: 'qa'; officePolicyHash?: never; officePilot?: never }
    | { kind: 'office'; officePolicyHash: string; officePilot: LarkOfficePilot }
  );

function matchesOfficeBinding(
  input: Extract<AdmittedFeishuCodex, { kind: 'office' }>,
) {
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

// Internal only. The caller has already verified the SDK event, membership,
// pilot, exact text, group/DM scope, command precedence and leadership.
// Return the first persisted route, even when a pilot has since changed.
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
    (input.kind !== 'qa' && input.kind !== 'office') ||
    (input.kind === 'qa' &&
      ('officePolicyHash' in input || 'officePilot' in input)) ||
    (input.kind === 'office' && !matchesOfficeBinding(input))
  )
    throw new LarkMessageAdmissionRejected('INVALID_FEISHU_CODEX_ADMISSION');

  try {
    const { created, kind, jobId } = await persist(prisma, {
      authorized,
      anchor,
      senderOpenId,
      chatType,
      codexFeishu:
        input.kind === 'office'
          ? { idempotencyKey, officePolicyHash: input.officePolicyHash }
          : { idempotencyKey },
    });
    return { created, kind, jobId };
  } catch (error) {
    if (error instanceof LarkMessageAdmissionRejected)
      throw new LarkMessageAdmissionRejected('INVALID_FEISHU_CODEX_ADMISSION');
    throw new Error('FEISHU_CODEX_ADMISSION_FAILED');
  }
}
