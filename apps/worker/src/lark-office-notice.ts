import { officeStageText } from '@deepauto/contracts';
import {
  claimOfficeNotice,
  finishOfficeNotification,
  type OfficeScope,
  type PrismaClient,
} from '@deepauto/db';
import type { FeishuClient } from '@deepauto/lark';
import { waitForAcknowledgement, waitForLarkDelivery } from './lark-delivery';
import { officeCoverageText } from './lark-office-plan';
import type { OfficeServices } from './lark-office-search';

type Card = Parameters<FeishuClient['replyStatusCard']>[1];
type Notice = Exclude<
  Awaited<ReturnType<typeof claimOfficeNotice>>,
  null | 'skipped'
>;
function officeCard({ message: m, kind, version }: Notice): Card {
  if (kind === 'OFFICE_RECEIPT')
    return {
      title: '处理完成',
      text: '结果已私聊发送给发起人。',
      status: 'success',
    };
  if (m.cancelledAt)
    return {
      title: '任务已停止',
      text: '不会继续检索或自动重跑。',
      status: 'warning',
    };
  if (m.finalReply === 'UNKNOWN')
    return {
      title: '送达状态未确认',
      text: '请先核对是否收到回复，本次不会自动重发。',
      status: 'warning',
    };
  if (m.processingState === 'UNKNOWN')
    return {
      title: '执行结果未确认',
      text: '任务已停止，不会自动重跑。',
      status: 'warning',
    };
  if (m.processingState === 'FAILED') {
    const guidance: Record<string, string> = {
      TIMEOUT: '本次任务已超时，请缩小范围后重新提问。',
      DELIVERY_REJECTED: '本次结果未能送达，请检查消息接收设置。',
      BUDGET: '已达到处理上限，请缩小范围后重新提问。',
      MODEL: '本次整理未完成，请稍后重新提问。',
    };
    return {
      title: '本次检索未完成',
      text: guidance[version] ?? '本次检索未能完成，请稍后查看任务状态。',
      status: 'error',
    };
  }
  if (m.processingState === 'COMPLETED')
    return {
      title:
        version === 'PARTIAL' && m.chatType === 'P2P'
          ? '已交付部分结果'
          : '处理完成',
      text: '已回复本次请求。',
      status: 'success',
    };
  const run = m.officeRun;
  const now = new Date();
  const elapsed = run
    ? Math.max(0, Math.floor((now.getTime() - run.createdAt.getTime()) / 1000))
    : 0;
  const stage =
    kind === 'OFFICE_CARD' ? '已受理，正在准备检索' : officeStageText(run, now);
  const details =
    m.chatType === 'P2P' && run && kind === 'OFFICE_PROGRESS'
      ? officeCoverageText(run.coverage)
      : '';
  const help =
    m.chatType === 'GROUP'
      ? '在本话题 @ 我可补充条件、查询任务状态或发送 /kill 停止。'
      : '回复原问题或本卡片可补充条件。发送「任务状态」查询，或发送 /kill 停止。';
  return {
    title: stage,
    text: [details, `已用 ${elapsed} 秒 · ${m.publicTaskId}`, help]
      .filter(Boolean)
      .join('\n'),
    status: 'info',
  };
}

export async function deliverOfficeNotices(
  db: PrismaClient,
  scope: OfficeScope,
  client: Pick<FeishuClient, 'reply' | 'replyStatusCard' | 'updateStatusCard'>,
  services: Pick<OfficeServices, 'direct'>,
) {
  for (let i = 0; i < 12; i++) {
    const notice = await claimOfficeNotice(db, scope);
    if (!notice) return;
    if (notice === 'skipped') continue;
    const { message: m, kind, cardId } = notice;
    const key = `office-notice:${notice.id}`;
    const anchor = {
      appId: m.appId,
      tenantKey: m.tenantKey,
      chatId: m.chatId,
      messageId: m.messageId,
    };
    const card = officeCard(notice);
    let result: { sent: string } | 'UNKNOWN' | 'SKIPPED' = 'UNKNOWN';
    try {
      const expired =
        kind === 'OFFICE_TERMINAL' && notice.version === 'OAUTH_EXPIRED';
      if (kind === 'OFFICE_REAUTHORIZE' || expired) {
        const text = expired
          ? '本次查询的授权等待已过期，未开始检索。如需继续，请重新提问。'
          : '当前飞书授权暂不可用，请私聊发送「重新授权飞书」后重新提问。';
        const id =
          m.chatType === 'P2P'
            ? await waitForLarkDelivery(client.reply(anchor, text, key))
            : (
                await waitForLarkDelivery(
                  services.direct(m.senderOpenId, text, key),
                )
              )?.messageId;
        if (id) result = { sent: id };
      } else if (cardId) {
        if (
          await waitForAcknowledgement(
            client.updateStatusCard({ ...anchor, messageId: cardId }, card),
          )
        )
          result = { sent: cardId };
      } else if (kind === 'OFFICE_CARD') {
        const id = await waitForLarkDelivery(
          client.replyStatusCard(anchor, card, key),
        );
        if (id) result = { sent: id };
      } else if (
        kind === 'OFFICE_RECEIPT' ||
        (kind === 'OFFICE_TERMINAL' &&
          !m.cancelledAt &&
          (m.finalReply === 'SKIPPED' || m.finalReply === 'UNKNOWN') &&
          !['AUTHORIZATION', 'IDENTITY', 'AUTH_CHANGED', 'AUDIT'].includes(
            notice.version,
          ))
      ) {
        const id = await waitForLarkDelivery(
          client.reply(anchor, card.text, key),
        );
        if (id) result = { sent: id };
      } else result = 'SKIPPED';
    } catch {
      // 发出请求后无法确认结果，不重新发送。卡片与正文分别结算。
      result = 'UNKNOWN';
    }
    await finishOfficeNotification(db, scope, notice, result);
  }
}
