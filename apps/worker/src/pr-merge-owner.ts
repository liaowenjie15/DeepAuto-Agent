import type { MergeOwnerKind, PrismaClient } from '@deepauto/db';

type Rule = { kind: MergeOwnerKind; key: string; memberId: string };
type OwnerInput = {
  repository: string;
  number: number;
  paths: string[];
  taskKey: string | null;
  proposerId: string | null;
};
export function selectMergeOwner(input: OwnerInput, rules: Rule[]) {
  const pr = input.repository + '#' + input.number;
  const exact = (kind: MergeOwnerKind, key: string | null) =>
    rules.find((row) => row.kind === kind && row.key === key);
  const assigned = exact('EXPLICIT', pr) ?? exact('EXPLICIT', input.taskKey);
  if (assigned) return { memberId: assigned.memberId, reason: 'EXPLICIT' };
  const periodic = exact('PERIODIC', pr) ?? exact('PERIODIC', input.taskKey);
  if (periodic) return { memberId: periodic.memberId, reason: 'PERIODIC' };
  if (input.proposerId)
    return { memberId: input.proposerId, reason: 'PROPOSER' };
  const task = exact('TASK', input.taskKey);
  if (task) return { memberId: task.memberId, reason: 'TASK' };
  const modules = rules
    .filter((row) => row.kind === 'MODULE')
    .sort((a, b) => b.key.length - a.key.length);
  const matches = new Set<string>();
  for (const path of input.paths) {
    const file = input.repository + '/' + path;
    const owner = modules.find(
      (row) =>
        file === row.key || file.startsWith(row.key.replace(/\/$/, '') + '/'),
    );
    if (owner) matches.add(owner.memberId);
  }
  if (matches.size > 1) return null;
  for (const memberId of matches) return { memberId, reason: 'MODULE' };
  const fallback = exact('DEFAULT', '*');
  return fallback ? { memberId: fallback.memberId, reason: 'DEFAULT' } : null;
}

export async function resolveMergeOwner(
  db: PrismaClient,
  workspaceId: string,
  input: OwnerInput,
  botUserId: string,
  botOpenId?: string,
) {
  const rules = await db.workspaceMergeOwner.findMany({
    where: { workspaceId },
    select: { memberId: true, key: true, kind: true },
  });
  const selected = selectMergeOwner(input, rules);
  if (!selected) return null;
  const member = await db.workspaceMember.findFirst({
    where: { workspaceId, id: selected.memberId, active: true },
    select: { larkOpenId: true, githubUserId: true, githubLogin: true },
  });
  if (
    !member?.larkOpenId ||
    !/^ou_[a-z0-9_-]+$/i.test(member.larkOpenId) ||
    member.larkOpenId === botOpenId ||
    member.githubUserId === botUserId ||
    member.githubLogin?.endsWith('[bot]')
  )
    return null;
  return { ...selected, openId: member.larkOpenId };
}
