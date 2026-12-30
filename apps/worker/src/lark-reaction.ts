import type { LarkReactionEmoji } from '@deepauto/lark';
import { z } from 'zod';

const supportedReactions = [
  'OK',
  'OnIt',
  'THANKS',
  'WAVE',
  'THINKING',
  'THUMBSUP',
  'PARTY',
  'LAUGH',
  'HUG',
] as const satisfies readonly LarkReactionEmoji[];
export const modelReaction = z.enum(supportedReactions);
const deepSeekResponse = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().trim().pipe(modelReaction) }),
      }),
    )
    .min(1),
});

export async function selectCodexFeishuReaction(
  instruction: string,
  apiKey?: string,
): Promise<LarkReactionEmoji> {
  if (!apiKey) return selectLarkReaction(instruction);
  const signal = AbortSignal.timeout(1_500);
  try {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'deepseek-flash',
        thinking: { type: 'disabled' },
        max_tokens: 16,
        messages: [
          {
            role: 'system',
            content: `Classify the message. Return exactly one of: ${supportedReactions.join(', ')}.`,
          },
          { role: 'user', content: instruction },
        ],
      }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return selectLarkReaction(instruction);
    }
    const result = deepSeekResponse.safeParse(await response.json());
    if (result.success && !signal.aborted) {
      return result.data.choices[0]!.message.content;
    }
  } catch {
    // The existing local selector handles timeouts and provider errors.
  }
  return selectLarkReaction(instruction);
}

export function selectLarkReaction(instruction: string): LarkReactionEmoji {
  const text = instruction.trim();
  if (!text || Buffer.byteLength(text) > 1_024) return 'OK';

  if (
    /请(?:你|帮|查|看|说|问|给|写|建|发|改)|帮我|麻烦(?:你|帮)|\b(?:please|could you|can you)\b/i.test(
      text,
    )
  )
    return 'OnIt';
  if (
    /[?？]$|^(?:怎么|为什么|如何|什么是|\b(?:how|why|what|who|where|when)\b)/i.test(
      text,
    )
  )
    return 'THINKING';
  if (/谢谢|感谢|多谢|\b(?:thanks|thank you)\b/i.test(text)) return 'THANKS';
  if (
    /^(?:你们?好|大家好|早上好|晚上好|嗨|哈喽|\b(?:hi|hello|hey)\b)/i.test(text)
  )
    return 'WAVE';
  if (/恭喜|祝贺|\bcongrats\b/i.test(text)) return 'PARTY';
  if (/笑死|哈哈|\b(?:haha|lol)\b/i.test(text)) return 'LAUGH';
  if (/辛苦了|抱抱|\bsending hugs\b/i.test(text)) return 'HUG';
  if (/^(?:同意|赞同|没问题|\b(?:agreed|sounds good)\b)/i.test(text))
    return 'THUMBSUP';
  return 'OK';
}
