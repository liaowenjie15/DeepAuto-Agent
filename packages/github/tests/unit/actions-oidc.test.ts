import { expect, test } from 'bun:test';
import type { JWTPayload } from 'jose';
import {
  assertGitHubActionsOidcClaims,
  verifyGitHubActionsOidcToken,
} from '../../src/actions-oidc';

const policy = {
  audience: 'deepauto-actions',
  repository: 'liaowenjie15/deepauto-harness-sandbox',
  repositoryId: '1423344804',
  workflowRef:
    'liaowenjie15/deepauto-harness-sandbox/.github/workflows/deepauto-execute.yml@refs/heads/main',
  ref: 'refs/heads/main',
  eventName: 'workflow_dispatch',
};

const claims: JWTPayload = {
  repository: policy.repository,
  repository_id: policy.repositoryId,
  workflow_ref: policy.workflowRef,
  ref: policy.ref,
  event_name: policy.eventName,
  run_id: '12345',
  run_attempt: 1,
};

test('accepts only the configured GitHub Actions repository and workflow', () => {
  expect(assertGitHubActionsOidcClaims(claims, policy)).toEqual({
    repository: policy.repository,
    repository_id: policy.repositoryId,
    workflow_ref: policy.workflowRef,
    ref: policy.ref,
    event_name: policy.eventName,
    run_id: '12345',
    run_attempt: 1,
  });
  expect(() =>
    assertGitHubActionsOidcClaims(
      { ...claims, workflow_ref: 'untrusted-workflow' },
      policy,
    ),
  ).toThrow('workflow claim is not trusted');
  expect(() =>
    assertGitHubActionsOidcClaims(
      { ...claims, repository_id: '1423344805' },
      policy,
    ),
  ).toThrow('repository ID claim is not trusted');
  expect(() =>
    assertGitHubActionsOidcClaims(
      { ...claims, ref: 'refs/heads/feature' },
      policy,
    ),
  ).toThrow('ref claim is not trusted');
});

test('passes the configured audience to the JWT verifier before trusting claims', async () => {
  await expect(
    verifyGitHubActionsOidcToken('oidc-token', policy, async (token, input) => {
      expect(token).toBe('oidc-token');
      expect(input).toEqual(policy);
      return claims;
    }),
  ).resolves.toMatchObject({ run_id: '12345', run_attempt: 1 });
});

test('D02 each question workflow requires its own verified audience and exact repository, ref and event', async () => {
  const repository = 'liaowenjie15/DeepAuto-Agent';
  for (const [workflow, audience, other] of [
    ['codex.yml', 'deepauto-codex-smoke-v1', 'deepauto-codex-feishu-v1'],
    [
      'deepauto-feishu-codex.yml',
      'deepauto-codex-feishu-v1',
      'deepauto-codex-smoke-v1',
    ],
  ] as const) {
    const trust = {
      ...policy,
      repository,
      audience,
      workflowRef: `${repository}/.github/workflows/${workflow}@refs/heads/main`,
    };
    const valid = {
      ...claims,
      repository,
      workflow_ref: trust.workflowRef,
      iss: 'https://token.actions.githubusercontent.com',
      aud: audience,
    };
    const verify = (payload: JWTPayload) =>
      verifyGitHubActionsOidcToken(
        'fixture',
        trust,
        async (_input, expected) => {
          // The offline verifier stands in for the issuer/audience-checked JWKS call.
          if (payload.iss !== valid.iss || payload.aud !== expected.audience)
            throw new Error('Untrusted issuer or audience');
          return payload;
        },
      );
    await expect(verify(valid)).resolves.toMatchObject({
      repository,
      run_attempt: 1,
    });
    for (const change of [
      { iss: 'https://issuer.invalid' },
      { aud: other },
      { repository: 'other/repository' },
      { repository_id: '42' },
      { workflow_ref: trust.workflowRef.replace(workflow, 'other.yml') },
      { ref: 'refs/heads/other' },
      { event_name: 'push' },
    ])
      await expect(verify({ ...valid, ...change })).rejects.toThrow();
  }
});
