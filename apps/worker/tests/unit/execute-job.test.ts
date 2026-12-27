import { expect, mock, test } from 'bun:test';
import {
  hasQueuedRepositoryPermission,
  toExecutionStatus,
} from '../../src/execute-job';

test('反馈源码核查要求当前 GitHub 权限，身份缺失、权限撤销或执行类型改变均拒绝', async () => {
  const target = {
    repository: 'example/project',
    repositoryId: '42',
    githubUserId: '17',
    githubLogin: 'member',
  };
  const read = mock(async () => null);
  const check = (
    identity: 'REPOSITORY_ANALYSIS' | 'code',
    githubUserId?: string,
  ) =>
    hasQueuedRepositoryPermission(
      identity,
      'FEEDBACK',
      { read },
      { ...target, githubUserId },
    );
  expect(await check('REPOSITORY_ANALYSIS')).toBe(false);
  expect(await check('code', target.githubUserId)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  expect(await check('REPOSITORY_ANALYSIS', target.githubUserId)).toBe(false);
  expect(read).toHaveBeenCalledWith(target);
  expect(
    await hasQueuedRepositoryPermission(
      'REPOSITORY_ANALYSIS',
      'FEEDBACK',
      {
        read: async () => 'write',
      },
      target,
    ),
  ).toBe(true);
  expect(
    await hasQueuedRepositoryPermission(
      'REPOSITORY_ANALYSIS',
      'UNCLASSIFIED',
      undefined,
      {},
    ),
  ).toBe(true);
  expect(
    await hasQueuedRepositoryPermission('code', undefined, undefined, target),
  ).toBe(false);
});

test('maps every normalized Harness terminal status to persistence status', () => {
  expect(toExecutionStatus('completed')).toBe('COMPLETED');
  expect(toExecutionStatus('failed')).toBe('FAILED');
  expect(toExecutionStatus('cancelled')).toBe('CANCELLED');
  expect(toExecutionStatus('timed_out')).toBe('TIMED_OUT');
});
