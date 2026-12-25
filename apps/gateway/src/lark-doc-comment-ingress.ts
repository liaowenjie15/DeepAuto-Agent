import {
  authorizeInboundInvocation,
  type PrismaClient,
  recordDocComment,
} from '@deepauto/db';
import { parseDocCommentNotice } from '@deepauto/lark';
import type { LarkIngressConfiguration } from './lark-ingress';

export async function handleDocComment(
  db: PrismaClient,
  config: LarkIngressConfiguration,
  event: unknown,
  canAccept: () => boolean,
) {
  if (!canAccept() || !config.attachmentCipher) return;
  const notice = parseDocCommentNotice(event, config);
  if (!notice) return;
  const authorized = await authorizeInboundInvocation(db, notice.invocation);
  if (!authorized || !canAccept()) return;
  await recordDocComment(db, {
    ...notice,
    authorized,
    appId: config.appId,
    tenantKey: config.tenantKey,
    workspaceId: config.workspaceId,
    botOpenId: config.botOpenId,
    cipher: config.attachmentCipher,
    canAccept,
  });
}
