import { z } from 'zod';
import {
  codexFeishuNativeCapabilityId,
  codexFeishuPilotTextSchema,
  isFeishuQuestionCapability,
} from './codex-feishu';
import { codexSmokeFailureStageSchema } from './codex-smoke';
import { isSafeExecutionSummary } from './execution-summary-safety';

export const codexFeishuOfficeCapabilityId = 'codex.feishu-office.v1';
export const codexFeishuOfficeWorkflow = 'deepauto-feishu-office.yml';
export const codexFeishuOfficeAudience = 'deepauto-codex-feishu-office-v1';
export const larkOfficeCliVersion = '1.0.98';
export const larkOfficeSkillCount = 27;
export const officeResourceToken = z.string().regex(/^[A-Za-z0-9_]{8,128}$/);

export function isLarkOfficeDocumentUrl(value: string, documentId?: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname.endsWith('.feishu.cn') &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      url.href === value &&
      /^\/docx\/[A-Za-z0-9_]{8,128}$/.test(url.pathname) &&
      (!documentId || url.pathname === '/docx/' + documentId)
    );
  } catch {
    return false;
  }
}

export const larkOfficeDocumentUrl = z
  .string()
  .max(512)
  .refine((url) => isLarkOfficeDocumentUrl(url));
export function larkOfficeRawDocumentPath(url: string) {
  const documentId = new URL(url).pathname.slice('/docx/'.length);
  return `/open-apis/docx/v1/documents/${documentId}/raw_content`;
}

const resourceName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (value) =>
      value === value.normalize('NFC') && !/[\p{Cc}\p{Cf}<>@]/u.test(value),
  );

// Pilot fixtures use literal Markdown, with no resource imports or rich blocks.
const officeDocumentContent = z
  .string()
  .min(1)
  .max(1_000)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      !/^[\s]*@|[<>[\]]|https?:\/\//iu.test(value) &&
      !/\p{Cc}/u.test(value.replace(/[\n\t]/g, '')) &&
      isSafeExecutionSummary(value),
  );

export const larkOfficePilotSchema = z.strictObject({
  memberId: z.string().trim().min(1),
  groupChatId: z.string().regex(/^oc_[A-Za-z0-9]+$/),
  requests: z
    .array(
      z.discriminatedUnion('operation', [
        z.strictObject({
          operation: z.literal('read'),
          text: codexFeishuPilotTextSchema,
          url: larkOfficeDocumentUrl,
          identity: z.enum(['bot', 'user']),
        }),
        z.strictObject({
          operation: z.literal('create'),
          text: codexFeishuPilotTextSchema,
          folderToken: officeResourceToken,
          title: resourceName,
          format: z.literal('markdown'),
          content: officeDocumentContent,
        }),
        z.strictObject({
          operation: z.literal('field'),
          text: codexFeishuPilotTextSchema,
          appToken: officeResourceToken,
          tableId: z.string().regex(/^tbl[A-Za-z0-9]{5,125}$/),
          name: resourceName,
          fieldEditorsVerified: z.literal(true),
        }),
      ]),
    )
    .min(1)
    .max(20),
});

export type LarkOfficePilot = z.infer<typeof larkOfficePilotSchema>;
export type LarkOfficeRequest = LarkOfficePilot['requests'][number];

export const larkOfficeCommandSchema = z.strictObject({
  args: z.array(z.string().min(1).max(1_024)).min(2).max(10),
});
export const codexFeishuOfficeCallbackSchema = z.strictObject({
  attemptId: z.string().min(1).max(128),
  result: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('COMPLETED'),
      answerText: z.string().trim().min(1).max(3_500).optional(),
    }),
    z.strictObject({
      status: z.literal('FAILED'),
      failureStage: codexSmokeFailureStageSchema,
    }),
    z.strictObject({ status: z.literal('TIMED_OUT') }),
  ]),
});

export function isFeishuCodexCapability(capabilityId: string | null) {
  return (
    capabilityId === codexFeishuNativeCapabilityId ||
    isFeishuQuestionCapability(capabilityId) ||
    capabilityId === codexFeishuOfficeCapabilityId
  );
}
