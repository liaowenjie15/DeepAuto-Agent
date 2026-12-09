import { z } from 'zod';

const shaSchema = z.string().regex(/^[a-f0-9]{40}$/i);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/i);
const pathSchema = z.string().min(1).max(4_096);
const reviewTextSchema = z.string().trim().min(1).max(16_000);

export const prReviewChangedFileSchema = z.object({
  path: pathSchema,
  kind: z.enum(['text', 'binary', 'submodule', 'unavailable']),
});

export type PrReviewChangedFile = z.infer<typeof prReviewChangedFileSchema>;

export const prReviewSubjectSchema = z
  .object({
    schemaVersion: z.literal(1),
    workspaceId: z.string().trim().min(1),
    actorId: z.string().trim().min(1),
    repositoryId: z.string().trim().min(1),
    pullRequestNumber: z.number().int().positive(),
    baseSha: shaSchema,
    headSha: shaSchema,
    diffSha256: digestSchema,
    changedFiles: z.array(prReviewChangedFileSchema).min(1),
  })
  .superRefine((subject, context) => {
    const paths = new Set<string>();
    for (const file of subject.changedFiles) {
      if (paths.has(file.path)) {
        context.addIssue({
          code: 'custom',
          message: `Changed file appears twice: ${file.path}`,
        });
      }
      paths.add(file.path);
    }
  });

export type PrReviewSubject = z.infer<typeof prReviewSubjectSchema>;

export const prReviewFileCoverageSchema = z.object({
  path: pathSchema,
  status: z.enum(['reviewed', 'not_reviewed']),
  reason: reviewTextSchema.optional(),
});

export type PrReviewFileCoverage = z.infer<typeof prReviewFileCoverageSchema>;

export const prReviewFindingSchema = z
  .object({
    category: z.enum([
      'correctness',
      'security',
      'scalability',
      'maintainability',
    ]),
    severity: z.enum(['blocking', 'non_blocking']),
    path: pathSchema,
    line: z.number().int().positive().optional(),
    startLine: z.number().int().positive().optional(),
    body: reviewTextSchema,
    suggestion: reviewTextSchema.optional(),
  })
  .superRefine((finding, context) => {
    if (finding.startLine && !finding.line) {
      context.addIssue({
        code: 'custom',
        message: 'A review range requires an ending line',
      });
    }
    if (finding.startLine && finding.line && finding.startLine > finding.line) {
      context.addIssue({
        code: 'custom',
        message: 'A review range cannot end before it starts',
      });
    }
  });

export type PrReviewFinding = z.infer<typeof prReviewFindingSchema>;

export const prReviewTestGapSchema = z.object({
  path: pathSchema,
  behavior: reviewTextSchema,
  suggestedTestPath: pathSchema.optional(),
});

export type PrReviewTestGap = z.infer<typeof prReviewTestGapSchema>;

export const prReviewCheckSchema = z
  .object({
    source: z.enum(['agent', 'ci']),
    name: z.string().trim().min(1).max(200),
    status: z.enum(['passed', 'failed', 'pending', 'not_run']),
    command: z.string().trim().min(1).max(1_000).optional(),
    exitCode: z.number().int().optional(),
    commitSha: shaSchema.optional(),
    reason: reviewTextSchema.optional(),
  })
  .superRefine((check, context) => {
    if (check.source === 'ci' && !check.commitSha) {
      context.addIssue({
        code: 'custom',
        message: 'CI checks require the commit SHA they describe',
      });
    }
    if (
      check.source === 'agent' &&
      check.status !== 'not_run' &&
      !check.command
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Executed Agent checks require their command',
      });
    }
    if (
      check.source === 'agent' &&
      (check.status === 'passed' || check.status === 'failed') &&
      check.exitCode === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Finished Agent checks require an exit code',
      });
    }
    if (
      check.status === 'passed' &&
      check.exitCode !== undefined &&
      check.exitCode !== 0
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Passed checks cannot have a nonzero exit code',
      });
    }
    if (check.status === 'failed' && check.exitCode === 0) {
      context.addIssue({
        code: 'custom',
        message: 'Failed checks cannot have a zero exit code',
      });
    }
    if (check.status === 'not_run' && !check.reason) {
      context.addIssue({
        code: 'custom',
        message: 'Checks not run require a reason',
      });
    }
  });

export type PrReviewCheck = z.infer<typeof prReviewCheckSchema>;

export const prReviewResultSchema = z
  .object({
    subject: prReviewSubjectSchema,
    status: z.enum(['completed', 'incomplete', 'failed']),
    statusReason: reviewTextSchema.optional(),
    coverage: z.array(prReviewFileCoverageSchema),
    findings: z.array(prReviewFindingSchema),
    testGaps: z.array(prReviewTestGapSchema),
    checks: z.array(prReviewCheckSchema),
  })
  .superRefine((result, context) => {
    const changedFiles = new Map(
      result.subject.changedFiles.map((file) => [file.path, file]),
    );
    const coveredPaths = new Set<string>();
    for (const coverage of result.coverage) {
      const file = changedFiles.get(coverage.path);
      if (!file || coveredPaths.has(coverage.path)) {
        context.addIssue({
          code: 'custom',
          message: `Coverage has an unknown or duplicate path: ${coverage.path}`,
        });
        continue;
      }
      coveredPaths.add(coverage.path);
      if (file.kind !== 'text' && coverage.status === 'reviewed') {
        context.addIssue({
          code: 'custom',
          message: `Non-text content cannot be marked reviewed: ${coverage.path}`,
        });
      }
      if (coverage.status === 'not_reviewed' && !coverage.reason) {
        context.addIssue({
          code: 'custom',
          message: `Unreviewed files require a reason: ${coverage.path}`,
        });
      }
    }
    for (const file of result.subject.changedFiles) {
      if (!coveredPaths.has(file.path)) {
        context.addIssue({
          code: 'custom',
          message: `Changed file is absent from coverage: ${file.path}`,
        });
      }
    }
    for (const item of [...result.findings, ...result.testGaps]) {
      if (!changedFiles.has(item.path)) {
        context.addIssue({
          code: 'custom',
          message: `Review item refers to an unchanged path: ${item.path}`,
        });
      }
    }
    if (
      result.status === 'completed' &&
      result.coverage.some((file) => {
        const changed = changedFiles.get(file.path);
        return (
          (changed?.kind === 'text' && file.status !== 'reviewed') ||
          changed?.kind === 'unavailable'
        );
      })
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Completed reviews require every available text diff to be reviewed',
      });
    }
    if (result.status === 'completed' && result.statusReason) {
      context.addIssue({
        code: 'custom',
        message:
          'Completed reviews cannot have an incomplete or failure reason',
      });
    }
    if (result.status !== 'completed' && !result.statusReason) {
      context.addIssue({
        code: 'custom',
        message: 'Incomplete and failed reviews require a reason',
      });
    }
  });

export type PrReviewResult = z.infer<typeof prReviewResultSchema>;
