import { z } from 'zod';

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/i);
const safeAssessmentText = z
  .string()
  .trim()
  .min(3)
  .max(500)
  .refine(
    (value) =>
      !/-----BEGIN [^-]*PRIVATE KEY-----|\b(?:postgres(?:ql)?|mysql|mongodb):\/\/\S+|\b(?:ghp_|github_pat_|sk-)[A-Za-z0-9_-]+|\b(?:api[_-]?key|token|secret|password)\s*[=:]\s*\S+|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(
        value,
      ),
  );

export const codeTaskCheckSchema = z
  .object({
    source: z.literal('agent'),
    name: z.enum([
      'dependency_install',
      'lint',
      'typecheck',
      'build',
      'unit_tests',
      'integration_tests',
      'project_checks',
    ]),
    command: z.string().regex(/^[A-Za-z0-9:._ /-]{1,200}$/),
    status: z.enum(['passed', 'failed', 'not_run']),
    exitCode: z.number().int().min(0).max(255).optional(),
    reasonCode: z
      .enum([
        'not_configured',
        'tool_unavailable',
        'dependency_install_failed',
        'requires_external_services',
        'timed_out',
        'runner_error',
      ])
      .optional(),
  })
  .superRefine((check, context) => {
    if (check.status === 'not_run') {
      if (check.exitCode !== undefined || !check.reasonCode) {
        context.addIssue({
          code: 'custom',
          message: 'A skipped check needs a reason and no exit code',
        });
      }
    } else if (
      check.exitCode === undefined ||
      (check.reasonCode &&
        !(
          check.status === 'failed' &&
          ((check.reasonCode === 'timed_out' && check.exitCode === 124) ||
            (check.reasonCode === 'runner_error' && check.exitCode === 125))
        )) ||
      (check.status === 'passed' && check.exitCode !== 0) ||
      (check.status === 'failed' && check.exitCode === 0)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'An executed check needs its actual exit code',
      });
    }
  });

export type CodeTaskCheck = z.infer<typeof codeTaskCheckSchema>;

export const codeTaskTestAssessmentSchema = z
  .object({
    status: z.enum(['tests_changed', 'not_needed', 'missing', 'not_assessed']),
    reasonCode: z.enum([
      'tests_changed',
      'no_production_change',
      'agent_exemption',
      'missing_tests',
      'assessment_unavailable',
    ]),
    diffSha256: digestSchema,
    productionFileCount: z.number().int().nonnegative(),
    testFileCount: z.number().int().nonnegative(),
    scenarioCount: z.number().int().nonnegative(),
    scenarios: z.array(safeAssessmentText).max(20),
    reason: safeAssessmentText.optional(),
  })
  .superRefine((assessment, context) => {
    const expected = {
      tests_changed: 'tests_changed',
      no_production_change: 'not_needed',
      agent_exemption: 'not_needed',
      missing_tests: 'missing',
      assessment_unavailable: 'not_assessed',
    } as const;
    if (
      assessment.status !== expected[assessment.reasonCode] ||
      assessment.scenarioCount !== assessment.scenarios.length ||
      ((assessment.reasonCode === 'agent_exemption' ||
        assessment.reasonCode === 'missing_tests') &&
        !assessment.reason) ||
      (assessment.reasonCode === 'tests_changed' &&
        assessment.testFileCount === 0) ||
      (assessment.reasonCode === 'no_production_change' &&
        assessment.productionFileCount !== 0) ||
      (assessment.reasonCode === 'missing_tests' &&
        assessment.productionFileCount === 0) ||
      (assessment.reasonCode === 'agent_exemption' &&
        (assessment.productionFileCount === 0 ||
          assessment.testFileCount !== 0))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Test assessment does not match observed file changes',
      });
    }
  });

export type CodeTaskTestAssessment = z.infer<
  typeof codeTaskTestAssessmentSchema
>;
