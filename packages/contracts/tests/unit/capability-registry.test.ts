import { expect, test } from 'bun:test';
import {
  allowsExecutionCapabilitySource,
  createExecutionCapabilitySnapshot,
  resolveExecutionCapability,
  reviewExecutionCapabilitySchema,
  validateExecutionCapabilityRegistry,
} from '../../src/capability-registry';

test('registers the single supported PR-only execution capability', () => {
  const capability = resolveExecutionCapability();

  expect(capability.id).toBe('repository.change-pr.v1');
  expect(capability.writePolicy).toBe('pull-request-only');
  expect(allowsExecutionCapabilitySource(capability, 'github')).toBe(true);
  expect(allowsExecutionCapabilitySource(capability, 'feishu')).toBe(true);
});

test('defines a read-only PR review policy without registering it early', () => {
  expect(
    reviewExecutionCapabilitySchema.safeParse({
      id: 'repository.review-pr.v1',
      allowedSources: ['github'],
      repositoryAllowlist: 'workspace-enabled',
      executor: 'github-actions-codex',
      workflow: 'deepauto-review.yml',
      workflowPath: '.github/workflows/deepauto-review.yml',
      workflowRef: 'main',
      promptAdapter: 'gateway-review-bootstrap-v1',
      toolProfile: 'codex-repository-review-pr',
      sandbox: 'read-only',
      allowsAdditionalWritableDirectories: false,
      usesUserConfig: false,
      persistsSession: false,
      maximumDurationMinutes: 15,
      writePolicy: 'review-comments-only',
      validationTargets: ['verify:targets'],
      callbackSchema: 'review-result.v1',
      owner: 'platform-security',
      risk: 'high',
      securityReview: 'required',
    }).success,
  ).toBe(true);
  expect(() => resolveExecutionCapability('repository.review-pr.v1')).toThrow(
    'not registered',
  );
});

test('rejects duplicate execution capability registrations', () => {
  const capability = resolveExecutionCapability();

  expect(() =>
    validateExecutionCapabilityRegistry([capability, capability]),
  ).toThrow('registered twice');
});

test('creates a deterministic policy snapshot for execution audit records', () => {
  const capability = resolveExecutionCapability();

  expect(createExecutionCapabilitySnapshot(capability)).toEqual(
    createExecutionCapabilitySnapshot(capability),
  );
});
