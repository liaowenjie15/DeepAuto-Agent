import { expect, test } from 'bun:test';
import { attachmentPolicySchema } from '@deepauto/contracts';
import {
  inspectInboundAttachment,
  unsafeAttachmentText,
} from '../../src/attachment-inspection';

const policy = attachmentPolicySchema.parse({
  storageRoot: '/private/artifacts',
});
test('rejects executable/double extensions, non-UTF8, NUL and sensitive text without model calls', async () => {
  for (const [name, bytes] of [
    ['payload.exe.txt', Buffer.from('fixture')],
    ['secret.key', Buffer.from('fixture')],
    ['requirements.md', Buffer.from([255, 254, 0])],
    ['requirements.md', Buffer.from('x\0y')],
    ['requirements.md', Buffer.from('const clientSecret = `fixture`;')],
  ] as const) {
    await expect(
      inspectInboundAttachment(bytes, { kind: 'file', name }, policy),
    ).rejects.toThrow();
  }
  const text = await inspectInboundAttachment(
    Buffer.from('# 需求\n分析界面布局'),
    { kind: 'file', name: 'requirements.md' },
    policy,
  );
  expect(text.mediaType).toBe('text/markdown');
  expect(text.text).toContain('需求');
  expect(unsafeAttachmentText('身份证：fixture')).toBe(true);
});
