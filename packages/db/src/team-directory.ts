import { z } from 'zod';
import type { Prisma } from './generated/prisma/client';

type Directory = Pick<Prisma.TransactionClient, 'workspaceMember'>;
export type TeamMemberLookup = {
  type: 'name' | 'openId' | 'githubLogin' | 'githubUserId';
  value: string;
};

export const larkMentions = z.array(
  z.strictObject({
    key: z.string().regex(/^@_user_\d+$/),
    openId: z.string().trim().min(1).max(191),
  }),
);
export type LarkMention = z.infer<typeof larkMentions>[number];

const select = {
  id: true,
  displayName: true,
  larkOpenId: true,
  githubUserId: true,
  githubIdentityBinding: {
    select: { githubUserId: true, githubLogin: true, invalidatedAt: true },
  },
} satisfies Prisma.WorkspaceMemberSelect;

function member(
  row: Prisma.WorkspaceMemberGetPayload<{ select: typeof select }>,
) {
  const binding = row.githubIdentityBinding;
  // 成员表中可能存在人工登记或已失效的 GitHub 信息，仅返回仍与本人一致的 OAuth 绑定。
  const verified =
    binding &&
    !binding.invalidatedAt &&
    row.larkOpenId &&
    row.githubUserId === binding.githubUserId
      ? binding
      : null;
  return {
    id: row.id,
    name: row.displayName,
    openId: row.larkOpenId,
    githubUserId: verified ? verified.githubUserId : null,
    githubLogin: verified ? verified.githubLogin : null,
  };
}

export type TeamMember = ReturnType<typeof member>;
export type TeamMemberResult =
  | { status: 'matched'; member: TeamMember }
  | { status: 'ambiguous' }
  | { status: 'not_found' };

function condition({
  type,
  value,
}: TeamMemberLookup): Prisma.WorkspaceMemberWhereInput {
  switch (type) {
    case 'name':
      return { displayName: value };
    case 'openId':
      return { larkOpenId: value };
    case 'githubUserId':
      return { githubUserId: value };
    case 'githubLogin':
      return {
        githubIdentityBinding: {
          is: {
            invalidatedAt: null,
            githubLogin: { equals: value, mode: 'insensitive' },
          },
        },
      };
  }
}

// 一批只查一次，按请求顺序返回。不同标识指向同一个人时只保留第一次命中。
export async function resolveTeamMembers(
  db: Directory,
  workspaceId: string,
  lookups: readonly TeamMemberLookup[],
): Promise<TeamMemberResult[]> {
  if (!lookups.length) return [];
  const queries = lookups.map(({ type, value }) => ({
    type,
    value: value.trim(),
  }));
  const rows = await db.workspaceMember.findMany({
    where: { workspaceId, active: true, OR: queries.map(condition) },
    select,
  });
  const candidates = rows.map(member);
  const seen = new Set<string>();
  const results: TeamMemberResult[] = [];
  for (const { type, value } of queries) {
    const matches = candidates.filter(
      (item) =>
        value &&
        (type === 'githubLogin'
          ? item.githubLogin?.toLowerCase() === value.toLowerCase()
          : item[type] === value),
    );
    const [first] = matches;
    if (!first) results.push({ status: 'not_found' });
    else if (matches.length > 1) results.push({ status: 'ambiguous' });
    else if (!seen.has(first.id)) {
      seen.add(first.id);
      results.push({ status: 'matched', member: first });
    }
  }
  return results;
}

export async function resolveTeamMember(
  db: Directory,
  workspaceId: string,
  lookup: TeamMemberLookup,
): Promise<TeamMemberResult> {
  const [result] = await resolveTeamMembers(db, workspaceId, [lookup]);
  if (!result) throw new Error('Missing team lookup result');
  return result;
}

export async function listTeamMembers(db: Directory, workspaceId: string) {
  const rows = await db.workspaceMember.findMany({
    where: { workspaceId, active: true },
    select,
    orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
  });
  return rows.map(member);
}
