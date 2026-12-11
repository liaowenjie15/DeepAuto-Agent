import { z } from 'zod';

export const inboundAttachmentReferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('image'),
    resourceKey: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().trim().max(255).optional(),
  }),
  z.strictObject({
    kind: z.literal('file'),
    resourceKey: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().trim().min(1).max(255),
  }),
]);
export type InboundAttachmentReference = z.infer<
  typeof inboundAttachmentReferenceSchema
>;

export const attachmentPolicySchema = z.strictObject({
  enabled: z.boolean().default(false),
  storageRoot: z.string().trim().min(1),
  imageMaxBytes: z
    .number()
    .int()
    .positive()
    .max(10 * 1024 * 1024)
    .default(10 * 1024 * 1024),
  textMaxBytes: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024)
    .default(1024 * 1024),
  maxPerMessage: z.number().int().min(1).max(3).default(3),
  imageMaxPixels: z
    .number()
    .int()
    .positive()
    .max(40_000_000)
    .default(20_000_000),
  artifactMaxBytes: z
    .number()
    .int()
    .positive()
    .max(20 * 1024 * 1024)
    .default(20 * 1024 * 1024),
  inboundRetentionDays: z.literal(7).default(7),
  artifactRetentionDays: z.literal(30).default(30),
});
export type AttachmentPolicy = z.infer<typeof attachmentPolicySchema>;

export const attachmentQuestionCommandSchema = z.strictObject({
  publicId: z.string().regex(/^F_[a-f0-9]{32}$/),
  question: z.string().trim().min(1).max(2_000),
});
export const artifactQueryCommandSchema = z
  .string()
  .regex(/^\/artifact\s+(AR_[a-f0-9]{32})$/i);

export const artifactManifestSchema = z.strictObject({
  version: z.literal('task-artifact.v1'),
  name: z.string().trim().min(1).max(128),
  mediaType: z.enum(['text/markdown', 'text/plain', 'image/png', 'image/jpeg']),
  size: z
    .number()
    .int()
    .positive()
    .max(20 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ArtifactManifest = z.infer<typeof artifactManifestSchema>;
