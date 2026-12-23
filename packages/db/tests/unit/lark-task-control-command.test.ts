import { expect, test } from 'bun:test';
import { parseLarkTaskControlCommand as parse } from '../../src/lark-task-control-command';

const taskId = `T_${'a'.repeat(32)}`;

test('recognizes only exact task commands and equivalent Chinese aliases', () => {
  for (const [english, chinese] of [
    ['/status', '任务状态'],
    ['/cancel', '取消任务'],
    ['/tasks', '任务列表'],
    ['/task', '任务详情'],
  ]) {
    const argument = english === '/task' ? ` ${taskId}` : '';
    expect(parse(`${english}${argument}`)).toEqual(
      parse(`${chinese}${argument}`),
    );
  }
  expect(parse(`/cancel --conversation ${taskId}`)).toEqual({
    action: 'cancel',
    scope: 'workspace',
    publicTaskId: taskId,
    page: 1,
  });
  expect(parse('任务列表 2')?.page).toBe(2);
  for (const text of [
    '请取消最早的任务',
    '不要 /cancel',
    '/cancelled',
    'toString',
    '__proto__',
  ]) {
    expect(parse(text)).toBeNull();
  }
});

test('invalid selectors, ambiguous syntax and unbounded pagination never reach a model', () => {
  for (const text of [
    '/cancel internal-job-id',
    '/cancel 1',
    '/cancel --workspace',
    '/task',
    '/task T_bad',
    `/cancel ${taskId} extra`,
    '/tasks 0',
    '/tasks 100',
    '/tasks 1.5',
    '/status now',
    '/status\n/cancel',
  ]) {
    expect(parse(text)?.action).toBe('help');
  }
});

test('notification preference is an explicit self-scoped command', () => {
  expect(parse('/notifications quiet')).toEqual({
    action: 'notifications',
    scope: 'self',
    page: 1,
    notificationMode: 'quiet',
  });
  expect(parse('任务通知 normal')?.notificationMode).toBe('normal');
  expect(parse('/notifications --conversation quiet')?.action).toBe('help');
});

test('plans require opaque selectors and remain self-scoped', () => {
  const planId = `P_${'b'.repeat(32)}`;
  expect(parse(`/execute ${planId}`)?.publicPlanId).toBe(planId);
  expect(parse(`/plan ${planId}`)?.action).toBe('plan');
  expect(parse('/plan reset')?.action).toBe('plan_reset');
  expect(parse(`/execute --conversation ${planId}`)?.action).toBe('help');
  expect(parse('/execute 1')?.action).toBe('help');
  expect(parse('执行吧')).toBeNull();
});
