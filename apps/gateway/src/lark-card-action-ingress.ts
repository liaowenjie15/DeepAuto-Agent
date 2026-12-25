import { acceptMergeClick, type PrismaClient } from '@deepauto/db';
import { type CardToast, parseMergeCardAction } from '@deepauto/lark';
import type { LarkIngressConfiguration } from './lark-ingress';

const response: Record<
  Awaited<ReturnType<typeof acceptMergeClick>>,
  CardToast
> = {
  accepted: {
    toast: { type: 'info', content: '已受理，正在复核权限和 PR 状态。' },
  },
  duplicate: {
    toast: { type: 'info', content: '此卡片已处理，请查看卡片状态。' },
  },
  denied: {
    toast: { type: 'warning', content: '无法验证卡片或 GitHub 身份，未受理。' },
  },
  expired: { toast: { type: 'warning', content: '卡片已过期，请重新评审。' } },
};
export async function handleLarkCardAction(
  db: PrismaClient,
  config: LarkIngressConfiguration,
  event: unknown,
  canAccept: () => boolean,
): Promise<CardToast> {
  const action = parseMergeCardAction(event, config);
  if (!action || !config.attachmentCipher || !canAccept())
    return response.denied;
  const deadline = Date.now() + 2300;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const uncertain: CardToast = {
    toast: {
      type: 'warning',
      content: '暂时无法确认受理结果，请查看卡片状态。',
    },
  };
  try {
    return await Promise.race([
      acceptMergeClick(db, config, {
        ...action,
        cipher: config.attachmentCipher,
        canAccept: () => canAccept() && Date.now() < deadline,
      }).then((state) => response[state]),
      new Promise<CardToast>((resolve) => {
        timer = setTimeout(() => resolve(uncertain), 2400);
      }),
    ]);
  } catch {
    console.warn('Lark merge admission unavailable');
    return uncertain;
  } finally {
    clearTimeout(timer);
  }
}
