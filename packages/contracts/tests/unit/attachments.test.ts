import { expect, test } from 'bun:test';
import {
  artifactManifestSchema,
  attachmentPolicySchema,
  inboundAttachmentReferenceSchema,
} from '../../src/attachments';

test('attachment policy cannot widen the agreed size, count or retention limits', () => {
  const policy = attachmentPolicySchema.parse({
    storageRoot: '/private/artifacts',
  });
  expect(policy.enabled).toBe(false);
  expect(policy.imageMaxBytes).toBe(10 * 1024 * 1024);
  expect(policy.inboundRetentionDays).toBe(7);
  expect(policy.artifactRetentionDays).toBe(30);
  for (const value of [
    { maxPerMessage: 4 },
    { imageMaxBytes: 10 * 1024 * 1024 + 1 },
    { textMaxBytes: 1024 * 1024 + 1 },
    { inboundRetentionDays: 30 },
  ])
    expect(
      attachmentPolicySchema.safeParse({
        storageRoot: '/private/artifacts',
        ...value,
      }).success,
    ).toBe(false);
});
test('provider reference is typed and an artifact is a bounded hash-bound object', () => {
  expect(
    inboundAttachmentReferenceSchema.safeParse({
      kind: 'file',
      resourceKey: 'bound-resource',
    }).success,
  ).toBe(false);
  expect(
    inboundAttachmentReferenceSchema.safeParse({
      kind: 'image',
      resourceKey: 'bound-resource',
      url: 'https://example.invalid',
    }).success,
  ).toBe(false);
  expect(
    artifactManifestSchema.safeParse({
      version: 'task-artifact.v1',
      name: 'report.md',
      mediaType: 'text/markdown',
      size: 100,
      sha256: 'a'.repeat(64),
    }).success,
  ).toBe(true);
  expect(
    artifactManifestSchema.safeParse({
      version: 'task-artifact.v1',
      name: 'report.zip',
      mediaType: 'application/zip',
      size: 100,
      sha256: 'a'.repeat(64),
    }).success,
  ).toBe(false);
});
