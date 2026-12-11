import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unsafeAttachmentText } from '@deepauto/db';

export { unsafeAttachmentText } from '@deepauto/db';

import type { AttachmentPolicy } from '@deepauto/contracts';

export type InspectedAttachment = {
  bytes: Buffer;
  mediaType: 'image/png' | 'image/jpeg' | 'text/plain' | 'text/markdown';
  text?: string;
};
export function safeAttachmentName(name: string) {
  return (
    name
      .normalize('NFKC')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Remove ASCII control characters from attachment names.
      .replace(/[\u0000-\u001f\u007f/\\<>:"|?*]/g, '_')
      .slice(0, 100) || 'attachment'
  );
}
async function inspectImage(
  bytes: Buffer,
  maxPixels: number,
): Promise<InspectedAttachment> {
  const png = bytes
    .subarray(0, 8)
    .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!png && !jpeg) throw new Error('Attachment type rejected');
  const child = spawn(
    '/usr/bin/bwrap',
    [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      '--ro-bind',
      '/usr',
      '/usr',
      '--ro-bind',
      '/lib',
      '/lib',
      '--ro-bind-try',
      '/lib64',
      '/lib64',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--dir',
      '/etc',
      '--ro-bind-try',
      '/etc/fonts',
      '/etc/fonts',
      '--setenv',
      'PATH',
      '/usr/bin:/bin',
      '--setenv',
      'LANG',
      'C.UTF-8',
      '--setenv',
      'OMP_THREAD_LIMIT',
      '1',
      '--setenv',
      'OPENBLAS_NUM_THREADS',
      '1',
      '--ro-bind',
      fileURLToPath(new URL('./attachment-inspector.py', import.meta.url)),
      '/inspector.py',
      '/usr/bin/python3',
      '-I',
      '/inspector.py',
    ],
    {
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => child.kill('SIGKILL'), 65_000);
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 11 * 1024 * 1024) child.kill('SIGKILL');
    else chunks.push(chunk);
  });
  child.stdin.on('error', () => child.kill('SIGKILL'));
  child.stdin.end(bytes);
  const code = await new Promise<number | null>((done) => {
    child.once('close', done);
    child.once('error', () => done(1));
  });
  clearTimeout(timer);
  if (code !== 0 || size > 11 * 1024 * 1024)
    throw new Error('Attachment image inspection unavailable');
  const output = Buffer.concat(chunks);
  const newline = output.indexOf(10);
  const length = Number(output.subarray(0, newline).toString('ascii'));
  if (
    newline < 1 ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > 700_000
  )
    throw new Error('Attachment inspection rejected');
  const header = JSON.parse(
    output.subarray(newline + 1, newline + 1 + length).toString('utf8'),
  );
  if (
    header.classification !== 'approved-text-layout' ||
    header.inspection !== 'confident-local-ocr-layout-v1' ||
    !Number.isInteger(header.width) ||
    !Number.isInteger(header.height) ||
    header.width < 1 ||
    header.height < 1 ||
    header.width * header.height > maxPixels ||
    typeof header.text !== 'string' ||
    unsafeAttachmentText(header.text)
  )
    throw new Error('Attachment content rejected');
  const normalized = output.subarray(newline + 1 + length);
  if (!normalized.length || normalized.length > 10 * 1024 * 1024)
    throw new Error('Attachment inspection rejected');
  return { bytes: normalized, mediaType: 'image/png' };
}
export async function inspectInboundAttachment(
  bytes: Buffer,
  reference: { kind: string; name?: string },
  policy: AttachmentPolicy,
): Promise<InspectedAttachment> {
  if (!bytes.length) throw new Error('Attachment is empty');
  if (reference.kind === 'image') {
    if (bytes.length > policy.imageMaxBytes)
      throw new Error('Attachment exceeds budget');
    return inspectImage(bytes, policy.imageMaxPixels);
  }
  if (
    bytes.length > policy.textMaxBytes ||
    !/\.(?:txt|md|markdown)$/i.test(reference.name ?? '') ||
    /\.(?:exe|js|sh|bat|cmd|zip|pem|key|env)\./i.test(reference.name ?? '') ||
    /(?:^|[./\\])(?:\.env|secrets?|credentials?)(?:[./\\]|$)/i.test(
      reference.name ?? '',
    )
  )
    throw new Error('Attachment type rejected');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject binary control characters in text attachments.
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text) ||
    unsafeAttachmentText(text)
  )
    throw new Error('Attachment content rejected');
  return {
    bytes,
    text,
    mediaType: /\.(?:md|markdown)$/i.test(reference.name ?? '')
      ? 'text/markdown'
      : 'text/plain',
  };
}
