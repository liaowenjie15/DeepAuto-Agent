import {
  isOfficeReadGrant,
  officeAuthorizationText,
} from '@deepauto/contracts';
import {
  consumeLarkOAuthState,
  type LarkTokenCipher,
  officeAuthorizationStatus,
  type PrismaClient,
  saveLarkUserConnection,
} from '@deepauto/db';
import type { createLarkOAuthProvider } from '@deepauto/lark';
import type { Hono } from 'hono';

export type LarkOAuthConfiguration = {
  workspaceId: string;
  tenantKey: string;
  appId: string;
  provider: ReturnType<typeof createLarkOAuthProvider>;
  cipher: LarkTokenCipher;
};

export function mountLarkOAuth(
  app: Hono,
  prisma: PrismaClient,
  oauth?: LarkOAuthConfiguration,
) {
  app.get('/callback', async (context) => {
    if (!oauth?.workspaceId) return context.notFound();
    context.header('Cache-Control', 'no-store');
    context.header('Referrer-Policy', 'no-referrer');
    const code = context.req.query('code');
    const state = context.req.query('state');
    const reject = () =>
      context.text('授权未完成。请返回飞书重新发起授权。', 400);
    if (
      !code ||
      code.length > 256 ||
      !state ||
      state.length > 128 ||
      context.req.queries('state')?.length !== 1 ||
      context.req.queries('code')?.length !== 1
    )
      return reject();
    try {
      const { appId, tenantKey, workspaceId, cipher, provider } = oauth;
      const claimed = await consumeLarkOAuthState(prisma, state, {
        appId,
        tenantKey,
        workspaceId,
      });
      if (!claimed) return reject();
      const tokens = await provider.exchangeCode(
        code,
        claimed.officeRead ? claimed.scopes : null,
      );
      const identity = await provider.getIdentity(tokens.accessToken);
      if (
        !(await saveLarkUserConnection(prisma, {
          state: claimed,
          appId,
          ...identity,
          tokens,
          cipher,
        }))
      )
        return reject();
      if (!claimed.officeRead) return context.text('授权已保存，请返回飞书。');
      const status = await officeAuthorizationStatus(prisma, claimed, {
        sequence: claimed.sequence,
        excess: !isOfficeReadGrant(tokens.scopes, claimed.scopes),
      });
      return context.text(
        (claimed.resumeMessageId ? '原只读请求已重新排队。\n' : '') +
          officeAuthorizationText(status),
      );
    } catch {
      // 失败或换证结果未知时保留已消费状态，不重复交换，也不回显上游错误。
      return reject();
    }
  });
}
