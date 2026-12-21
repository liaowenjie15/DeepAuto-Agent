import {
  createExecutionRouter,
  type ExecutionAdapter,
} from '../../apps/worker/src/execution-router';
import {
  executionMatrix,
  type ExpectedExecution,
  syntheticRepository,
} from './execution-matrix';

// Old single-purpose tests override just the operations they exercise. A wrong
// capability must fail the fixture instead of falling back to another adapter.
export function testExecutionRouter(
  overrides: Partial<
    Record<ExpectedExecution['id'], Partial<ExecutionAdapter>>
  > = {},
) {
  return createExecutionRouter(
    executionMatrix.map((row) => {
      const unexpected = async (): Promise<never> => {
        throw new Error(`Unexpected fixture executor: ${row.id}`);
      };
      return {
        id: row.id,
        workflow: row.workflow,
        executor: {
          capabilityId: row.id,
          isConfiguredForRepository: (id: string) =>
            id === syntheticRepository(row).repositoryId,
          start: unexpected,
          getStatus: unexpected,
          cancel: unexpected,
          ...overrides[row.id],
        },
      };
    }),
  );
}
