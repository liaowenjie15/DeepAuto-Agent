import {
  authorizeLarkFeedback,
  claimLarkDelivery,
  claimLarkFeedbackNotice,
  finishLarkDelivery,
  finishLarkFeedbackNotice,
  type LarkFeedbackScope,
  type PrismaClient,
} from '@deepauto/db';
import type { FeishuClient } from '@deepauto/lark';

export function waitForLarkDelivery<T>(
  attempt: Promise<T>,
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => resolve(undefined), 3_000);
    void attempt.then(
      (value) => {
        clearTimeout(deadline);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(deadline);
        reject(error);
      },
    );
  });
}

export async function waitForAcknowledgement(
  attempt: Promise<void>,
): Promise<boolean> {
  return Boolean(await waitForLarkDelivery(attempt.then(() => true)));
}

export async function deliverNextFeedbackNotice(
  prisma: PrismaClient,
  scope: LarkFeedbackScope,
  client: Pick<
    FeishuClient,
    'react' | 'replyStatusCard' | 'reply' | 'updateStatusCard'
  >,
) {
  const notice = await claimLarkFeedbackNotice(prisma, scope);
  if (!notice) return;
  const { message } = notice;
  const key = `lark-feedback:${notice.id}`;
  if (notice.version === '2') {
    const cardId = message.notifications[0]?.providerMessageId;
    let sent = false;
    try {
      if (cardId)
        sent = await waitForAcknowledgement(
          client.updateStatusCard(
            { ...message, messageId: cardId },
            {
              title: '正在核查代码',
              text: '已受理只读仓库分析，正在核查相关业务逻辑。',
              status: 'info',
            },
          ),
        );
    } finally {
      await finishLarkFeedbackNotice(
        prisma,
        scope,
        notice,
        sent && cardId ? { sent: cardId } : 'UNKNOWN',
      );
    }
    return;
  }
  if (notice.kind === 'FEEDBACK_CARD') {
    const receipt = {
      workspaceId: scope.workspaceId,
      invocationId: message.invocationId,
      kind: 'acknowledgement' as const,
    };
    const anchor = await claimLarkDelivery(prisma, receipt);
    if (!anchor) {
      await finishLarkFeedbackNotice(prisma, scope, notice, 'UNKNOWN');
      return;
    }
    // 表情与卡片独立记账。表情回执不确定时保留 UNKNOWN，卡片仍可正常送达。
    const sent = await waitForAcknowledgement(
      client.react(anchor, 'OnIt'),
    ).catch(() => false);
    await finishLarkDelivery(prisma, { ...receipt, sent });
  }
  if (!(await authorizeLarkFeedback(prisma, scope, message.id))) {
    await finishLarkFeedbackNotice(prisma, scope, notice, 'SKIPPED');
    return;
  }
  let providerId: string | undefined;
  try {
    providerId = await waitForLarkDelivery(
      notice.kind === 'FEEDBACK_LIMIT'
        ? client.reply(
            message,
            '已收到反馈，当前自动调查次数已达到上限，本次暂未启动调查。如需立即处理，请 @ 我并说明调查要求。',
            key,
          )
        : client.replyStatusCard(
            message,
            {
              title: '正在调查反馈',
              text: '已收到反馈，正在分析问题。',
              status: 'info',
            },
            key,
          ),
    );
  } finally {
    await finishLarkFeedbackNotice(
      prisma,
      scope,
      notice,
      providerId ? { sent: providerId } : 'UNKNOWN',
    );
  }
}
