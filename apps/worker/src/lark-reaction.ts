import type { LarkReactionEmoji } from '@deepauto/lark';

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
