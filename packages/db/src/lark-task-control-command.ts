export type LarkTaskControlCommand = {
  action:
    | 'status'
    | 'cancel'
    | 'tasks'
    | 'task'
    | 'notifications'
    | 'plan'
    | 'plan_reset'
    | 'execute'
    | 'help';
  scope: 'self' | 'workspace';
  publicTaskId?: string;
  page: number;
  notificationMode?: 'normal' | 'quiet';
  publicPlanId?: string;
  officeOnly?: true;
};

export const larkPublicTaskIdPattern = /^T_[a-f0-9]{32}$/;

// A recognized command with invalid arguments stays on the deterministic path.
// Neither a model nor an inbound caller can supply an actor or internal target ID.
export function parseLarkTaskControlCommand(
  text: string,
): LarkTaskControlCommand | null {
  if (text.trim() === '/kill')
    return { action: 'cancel', scope: 'self', page: 1, officeOnly: true };
  const [name, ...arguments_] = text.trim().split(/\s+/);
  const actions: Record<string, LarkTaskControlCommand['action']> = {
    '/status': 'status',
    任务状态: 'status',
    '/cancel': 'cancel',
    取消任务: 'cancel',
    '/tasks': 'tasks',
    任务列表: 'tasks',
    '/task': 'task',
    任务详情: 'task',
    '/notifications': 'notifications',
    任务通知: 'notifications',
    '/plan': 'plan',
    方案: 'plan',
    '/execute': 'execute',
    执行方案: 'execute',
  };
  const action =
    name && Object.hasOwn(actions, name) ? actions[name] : undefined;
  if (!action) return null;
  const scope = arguments_[0] === '--conversation' ? 'workspace' : 'self';
  const args = scope === 'workspace' ? arguments_.slice(1) : arguments_;
  const command: LarkTaskControlCommand = { action, scope, page: 1 };
  if (scope === 'self' && action === 'plan') {
    if (!args.length) return command;
    if (args.length === 1 && args[0] === 'reset')
      return { ...command, action: 'plan_reset' };
    if (args.length === 1 && /^P_[a-f0-9]{32}$/.test(args[0] ?? ''))
      return { ...command, publicPlanId: args[0] };
  }
  if (
    scope === 'self' &&
    action === 'execute' &&
    args.length === 1 &&
    /^P_[a-f0-9]{32}$/.test(args[0] ?? '')
  )
    return { ...command, publicPlanId: args[0] };
  if (
    action === 'notifications' &&
    scope === 'self' &&
    args.length === 1 &&
    (args[0] === 'normal' || args[0] === 'quiet')
  ) {
    return { ...command, notificationMode: args[0] };
  }
  if (action === 'tasks' && args.length <= 1) {
    if (args.length === 0) return command;
    if (/^[1-9]\d?$/.test(args[0] ?? '')) {
      return { ...command, page: Number(args[0]) };
    }
  }
  if (action === 'status' && args.length === 0) return command;
  if (action === 'cancel' && args.length === 0) return command;
  if (
    (action === 'task' || action === 'cancel') &&
    args.length === 1 &&
    larkPublicTaskIdPattern.test(args[0] ?? '')
  ) {
    return { ...command, publicTaskId: args[0] };
  }
  return { action: 'help', scope: 'self', page: 1 };
}
