import { createGitHubOAuthState, type PrismaClient } from '@deepauto/db';
import type { GitHubOAuthProvider } from '@deepauto/github';

/**
 * Builds the Feishu card link after ingress has already authenticated the
 * workspace member. It intentionally has no HTTP surface: a caller cannot
 * nominate another member ID in a URL or callback parameter.
 */
export async function createGitHubOAuthBindingUrl(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    larkOpenId: string;
    provider: GitHubOAuthProvider;
    now?: Date;
  },
): Promise<string | null> {
  const state = await createGitHubOAuthState(prisma, {
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    expectedLarkOpenId: input.larkOpenId,
    now: input.now,
  });
  return state ? input.provider.authorizationUrl(state) : null;
}
