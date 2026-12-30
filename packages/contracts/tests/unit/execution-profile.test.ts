import { expect, test } from 'bun:test';
import { executionMatrix } from '../../../../tests/fixtures/execution-matrix';
import {
  createExecutionCapabilitySnapshot,
  type ExecutionCapabilitySnapshot,
  registeredExecutionCapabilities,
  resolveExecutionCapability,
  validateExecutionCapabilityRegistry,
} from '../../src/capability-registry';
import {
  createAdmittedSnapshot,
  createExecutionProfiles,
  executionProfile,
  executionProfiles,
  expectedRunTitle,
  expectedWorkflowRef,
  resolveQueuedExecution,
  resolveStoredExecution,
} from '../../src/execution-profile';

test('P2-A02/A06: baseline registry and v1 policy hashes exclude standalone review', () => {
  expect(registeredExecutionCapabilities.map(({ id }) => id).sort()).toEqual(
    executionMatrix.map(({ id }) => id).sort(),
  );
  expect(
    validateExecutionCapabilityRegistry([
      resolveExecutionCapability('repository.change-pr.v1'),
    ]),
  ).toHaveLength(1);
  for (const row of executionMatrix) {
    const policy = resolveExecutionCapability(row.id);
    expect(policy).toMatchObject({
      workflow: row.workflow,
      workflowPath: `.github/workflows/${row.workflow}`,
      workflowRef: 'main',
      allowedSources: [...row.sources],
      maximumDurationMinutes: row.minutes,
      writePolicy: row.write,
      sandbox: row.sandbox,
      callbackSchema: row.callback,
    });
    const snapshot = createExecutionCapabilitySnapshot(policy);
    expect(snapshot.policyHash).toBe(row.policyHash);
    const reordered = Object.fromEntries(Object.entries(policy).reverse());
    const source = row.kind
      ? 'FEISHU'
      : row.id === 'codex.smoke.v1'
        ? 'INTERNAL'
        : 'GITHUB';
    expect(
      resolveQueuedExecution(
        { ...stored(snapshot), capabilityPolicy: reordered },
        source,
      ),
    ).toMatchObject({ ok: true, snapshot });
  }
});

function stored(snapshot: ExecutionCapabilitySnapshot) {
  return {
    capabilityId: snapshot.id,
    capabilityPolicyHash: snapshot.policyHash,
    capabilityPolicy: snapshot.policy,
  };
}

test('P2-A03/A04: full directory and explicit ID are mandatory', () => {
  for (const id of [
    undefined,
    null,
    '',
    ' ',
    'invalid',
    'repository.review-pr.v1',
    'constructor',
  ]) {
    expect(() => executionProfile(id)).toThrow('UNKNOWN_CAPABILITY');
    expect(() =>
      Reflect.apply(createAdmittedSnapshot, null, [id, 'github']),
    ).toThrow('UNKNOWN_CAPABILITY');
    expect(
      resolveQueuedExecution(
        {
          capabilityId: id ?? null,
          capabilityPolicyHash: null,
          capabilityPolicy: null,
        },
        'GITHUB',
      ),
    ).toEqual({ ok: false, reason: 'UNKNOWN_CAPABILITY' });
  }
  const entries = registeredExecutionCapabilities;
  for (const invalid of [
    entries.slice(1),
    entries.slice(0, -1),
    [...entries, entries[0]],
    [...entries, {}],
  ]) {
    expect(() => createExecutionProfiles(invalid)).toThrow(
      'INVALID_EXECUTION_DIRECTORY',
    );
  }
});

test('P2-A05/A06: eight allowed source pairs and exact workflow identities', () => {
  expect(executionProfiles).toHaveLength(7);
  let admitted = 0;
  for (const row of executionMatrix) {
    const snapshot = createAdmittedSnapshot(row.id, row.sources[0]);
    const profile = executionProfile(row.id);
    expect(snapshot.policyHash).toBe(row.policyHash);
    expect(snapshot.policy).toEqual(profile.policy);
    expect(profile.audience).toBe(row.audience);
    expect(profile.runAttempt).toBe(
      row.id.startsWith('codex.') ? 1 : 'existing-policy',
    );
    expect(expectedRunTitle(row.id, 'abc')).toBe(`${row.title} abc`);
    expect(expectedWorkflowRef(row.id, 'test/repo')).toBe(
      `test/repo/.github/workflows/${row.workflow}@refs/heads/main`,
    );
    for (const [source, dbSource] of [
      ['github', 'GITHUB'],
      ['internal', 'INTERNAL'],
      ['feishu', 'FEISHU'],
    ] as const) {
      const result = resolveQueuedExecution(stored(snapshot), dbSource);
      if (row.sources.some((value) => value === source)) {
        admitted++;
        expect(createAdmittedSnapshot(row.id, source)).toEqual(snapshot);
        expect(result).toEqual({ ok: true, profile, snapshot });
      } else {
        expect(() => createAdmittedSnapshot(row.id, source)).toThrow(
          'SOURCE_DENIED',
        );
        expect(result).toEqual({ ok: false, reason: 'SOURCE_DENIED' });
      }
    }
  }
  expect(admitted).toBe(8);
});

test('P2-B10: only compatible v1 metadata may drift and no snapshot is upgraded', () => {
  for (const row of executionMatrix) {
    const policy = resolveExecutionCapability(row.id);
    const source = row.kind
      ? 'FEISHU'
      : row.id === 'codex.smoke.v1'
        ? 'INTERNAL'
        : 'GITHUB';
    const snapshot = createExecutionCapabilitySnapshot({
      ...policy,
      owner: 'previous-owner',
    });
    const original = stored(snapshot);
    const plan = resolveQueuedExecution(original, source);
    if (row.kind)
      expect(plan).toEqual({ ok: false, reason: 'INCOMPATIBLE_POLICY' });
    else expect(plan).toMatchObject({ ok: true, snapshot });
    expect(resolveStoredExecution(original, source)).toMatchObject({
      ok: true,
      snapshot,
    });
    for (const invalid of [
      { ...original, capabilityPolicyHash: '0'.repeat(64) },
      { ...original, capabilityPolicy: { ...policy, unregistered: true } },
      {
        ...original,
        capabilityId:
          row.id === 'codex.smoke.v1'
            ? 'repository.change-pr.v1'
            : 'codex.smoke.v1',
      },
    ]) {
      expect(resolveQueuedExecution(invalid, source)).toEqual({
        ok: false,
        reason: 'INVALID_SNAPSHOT',
      });
    }
  }
  const policy = resolveExecutionCapability('repository.change-pr.v1');
  if (policy.id !== 'repository.change-pr.v1')
    throw new Error('Invalid fixture');
  for (const changed of [
    createExecutionCapabilitySnapshot({
      ...policy,
      maximumDurationMinutes: 46,
    }),
    createExecutionCapabilitySnapshot({
      ...policy,
      allowedSources: ['github'],
    }),
  ]) {
    expect(resolveQueuedExecution(stored(changed), 'GITHUB')).toEqual({
      ok: false,
      reason: 'INCOMPATIBLE_POLICY',
    });
  }
});
