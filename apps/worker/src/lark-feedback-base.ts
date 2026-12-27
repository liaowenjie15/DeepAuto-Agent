import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type LarkFeedbackScope,
  type PrismaClient,
  readAuthorizedFeedbackBase,
} from '@deepauto/db';
import {
  type createLarkDataClient,
  type FeedbackBaseTarget,
  feedbackBaseTarget,
} from '@deepauto/lark';
import { z } from 'zod';
import type { FeedbackBaseLink } from './lark-base-request';
import { parseFeedbackRunLink } from './lark-feedback-run';

export type FeedbackBaseReader = ReturnType<
  typeof createLarkDataClient
>['feedbackBase'];
type BaseConfig = LarkFeedbackScope & { base: FeedbackBaseReader };
type Source = { id: string; invocationId: string };

// 只把记录坐标和字段指向的规范运行摘要封入加密回执，不保存分享令牌或字段原文。
export const feedbackBaseReference = z.strictObject({
  target: feedbackBaseTarget,
  association: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
export type FeedbackBaseReference = z.infer<typeof feedbackBaseReference>;

export function resolveFeedbackBaseRun(
  text: string,
  actionsLink: string | null,
) {
  let association: string | null = null;
  if (actionsLink !== null) {
    const field = parseFeedbackRunLink(actionsLink);
    if (field === 'ambiguous') return field;
    if (
      !field ||
      field === 'invalid' ||
      !/^https:\/\/github\.com\/[^\s<>"'\x60，。！？；、（）【】《》()[\]]+$/iu.test(
        actionsLink,
      ) ||
      /https?:\/\//iu.test(actionsLink.slice(8))
    )
      return 'invalid';
    // 轮次、Job 和步骤都参与复核。消息里附加的定位条件不能掩盖字段换绑。
    association = createHash('sha256')
      .update(JSON.stringify(field))
      .digest('hex');
  }
  const link = parseFeedbackRunLink([text, actionsLink].join(' '));
  if (link === 'invalid' || link === 'ambiguous') return link;
  return { link, association };
}

async function readRecord(
  db: PrismaClient,
  config: BaseConfig,
  message: Source,
  target: FeedbackBaseTarget,
  phase: 'investigate' | 'deliver',
) {
  return readAuthorizedFeedbackBase(
    db,
    config,
    message,
    phase,
    'get_record',
    () => config.base.getRecord(target).catch(() => null),
  );
}

export async function readFeedbackBaseEvidence(
  db: PrismaClient,
  config: BaseConfig,
  message: Source,
  locator: FeedbackBaseLink,
  text: string,
) {
  let target = locator.target;
  if (locator.shareToken) {
    const token = locator.shareToken;
    const resolved = await readAuthorizedFeedbackBase(
      db,
      config,
      message,
      'investigate',
      'resolve_share',
      () => config.base.resolveShare(token).catch(() => null),
    );
    if (!resolved) return null;
    if (target && !isDeepStrictEqual(target, resolved))
      return 'ambiguous' as const;
    target = resolved;
  }
  if (!target) return null;
  const record = await readRecord(db, config, message, target, 'investigate');
  if (!record || record === 'invalid') return record;
  const result = resolveFeedbackBaseRun(text, record.actionsLink);
  if (typeof result === 'string') return result;
  return {
    link: result.link,
    reference: { target, association: result.association },
  };
}

export async function canDeliverFeedbackBase(
  db: PrismaClient,
  config: BaseConfig,
  message: Source,
  reference: FeedbackBaseReference,
) {
  const record = await readRecord(
    db,
    config,
    message,
    reference.target,
    'deliver',
  );
  if (!record || record === 'invalid') return false;
  const current = resolveFeedbackBaseRun('', record.actionsLink);
  return (
    typeof current !== 'string' && current.association === reference.association
  );
}

// 富文本的显示文字可能再次包含记录坐标，不能随附加描述交给模型。
export function redactFeedbackBaseText(
  text: string,
  reference: FeedbackBaseReference,
  shareToken?: string,
) {
  const ids = Object.values(reference.target);
  if (shareToken) ids.push(shareToken);
  for (const id of ids) text = text.replaceAll(id, ' ');
  return text;
}
