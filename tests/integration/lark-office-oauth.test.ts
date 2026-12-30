import { expect, test } from 'bun:test';
import { createGatewayApp } from '../../apps/gateway/src/app';
import { officeReadScopes } from '../../packages/contracts/src';
import {
  consumeLarkOAuthState,
  createLarkOAuthState,
  getLarkUserAccessToken,
  officeAuthorizationStatus,
  rejectNativeIdentity,
} from '../../packages/db';
import { createLarkOAuthProvider } from '../../packages/lark';
import { createOfficeFixture } from '../fixtures/lark-office';

const { db, scope, owner, openId, cipher, config, enqueue, run } =
  createOfficeFixture();
const search = ['offline_access', 'search:docs:read'];

// 只替换 HTTP 传输，授权页、换证、本人核验、刷新和落库均经过实际实现。
function authorization(duringRefresh?: () => Promise<void>) {
  const requests: { purpose: string; scope: unknown }[] = [];
  const upstream = {
    scopes: [...search],
    openId,
    failure: 0,
  };
  async function request(
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) {
    const req =
      input instanceof Request
        ? new Request(input, init)
        : new Request(String(input), init);
    if (req.url === 'https://open.feishu.cn/open-apis/authen/v1/user_info')
      return Response.json({
        code: 0,
        data: { open_id: upstream.openId, tenant_key: scope.tenantKey },
      });
    if (
      req.url !== 'https://open.feishu.cn/open-apis/authen/v2/oauth/token' ||
      req.method !== 'POST'
    )
      throw new Error('非预期的合成请求');
    const payload: unknown = await req.json();
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('grant_type' in payload) ||
      typeof payload.grant_type !== 'string'
    )
      throw new Error('未指定换证方式');
    requests.push({
      purpose: payload.grant_type,
      scope: 'scope' in payload ? payload.scope : null,
    });
    if (payload.grant_type === 'refresh_token' && duringRefresh)
      await duringRefresh();
    if (upstream.failure) return Response.json({ code: upstream.failure });
    return Response.json({
      code: 0,
      access_token: crypto.randomUUID(),
      refresh_token: crypto.randomUUID(),
      expires_in: 600,
      refresh_token_expires_in: 3600,
      scope: upstream.scopes.join(' '),
    });
  }
  const provider = createLarkOAuthProvider({
    ...config,
    fetch: Object.assign(request, {
      preconnect() {
        throw new Error('禁止外连');
      },
    }),
  });
  const app = createGatewayApp({
    prisma: db,
    githubWebhookSecret: crypto.randomUUID(),
    githubWorkspaceId: scope.workspaceId,
    githubBotMention: '@example',
    larkOAuth: { ...scope, cipher, provider },
  });
  async function exchange(
    scopes: readonly string[] = officeReadScopes,
    officeRead = true,
  ) {
    const state = await createLarkOAuthState(db, {
      ...owner,
      scopes,
      officeRead,
    });
    // 伪造的 URL 权限不能影响已保存的申请。
    return app.request(
      `/callback?code=synthetic&state=${state}&scope=docx:document:create`,
    );
  }
  const where = { ...scope, actorId: owner.actorId, officeRead: true };
  const current = () =>
    db.larkUserConnection.findFirstOrThrow({
      where,
      select: {
        grantSequence: true,
        scopes: true,
        nativeReadVerified: true,
        refreshUncertainAt: true,
      },
    });
  const expire = (officeRead = true) =>
    db.larkUserConnection.updateMany({
      where: { ...where, officeRead },
      data: { accessExpiresAt: new Date() },
    });
  const refresh = (officeGrant?: bigint, requiredScopes = ['offline_access']) =>
    getLarkUserAccessToken(db, {
      ...owner,
      officeGrant,
      cipher,
      requiredScopes,
      refresh: provider.refresh,
    });
  return { requests, upstream, exchange, current, expire, refresh, where };
}

test('P3 办公换证和并发刷新逐版收窄，状态查询不触发续期，旧写入连接独立', async () => {
  const { upstream, exchange, refresh, expire, current, requests } =
    authorization();
  await db.larkOfficePolicy.updateMany({
    where: scope,
    data: { nativeEnabled: true },
  });
  const issued = [...search, 'task:task:read'];
  upstream.scopes = [...issued, 'task:task:read'];
  const callback = await exchange([...officeReadScopes, 'search:docs:read']);
  expect(callback.status).toBe(200);
  const text = await callback.text();
  expect(text).toContain('本人只读授权已就绪');
  expect(text).toContain('云端执行已开启');
  expect(text).toContain('文档检索权限已获得');
  const { grantSequence } = await current();
  await expire();
  expect(await run(await enqueue('飞书授权状态'))).toEqual({ text });
  expect(requests).toEqual([
    { purpose: 'authorization_code', scope: officeReadScopes.join(' ') },
  ]);
  upstream.scopes = search;
  const values = await Promise.all([
    refresh(grantSequence),
    refresh(grantSequence, ['task:task:read']),
    refresh(grantSequence),
  ]);
  expect(Boolean(values[0]) && values[0] === values[2]).toBe(true);
  expect(values[1]).toBeNull();
  expect(await current()).toMatchObject({
    scopes: search,
    grantSequence,
    nativeReadVerified: true,
  });
  await expire();
  expect(Boolean(await refresh(grantSequence))).toBe(true);
  expect(requests.slice(1)).toEqual(
    [issued, search].map((scopes) => ({
      purpose: 'refresh_token',
      scope: scopes.join(' '),
    })),
  );
  upstream.scopes = ['offline_access', 'base:record:create'];
  expect((await exchange(upstream.scopes, false)).status).toBe(200);
  await expire(false);
  expect(Boolean(await refresh(undefined, ['base:record:create']))).toBe(true);
  expect(requests.slice(-2)).toEqual([
    { purpose: 'authorization_code', scope: null },
    { purpose: 'refresh_token', scope: null },
  ]);
  expect((await current()).nativeReadVerified).toBe(true);
});

test('P3 历史权限、同数替换、额外身份项和越界续期都不能授予云端资格', async () => {
  const { exchange, upstream, requests, current, expire, refresh } =
    authorization();
  const historical = Array.from({ length: 20 }, (_, i) =>
    i === 0 ? 'docx:document:create' : `synthetic:extra:${i}`,
  );
  for (const scopes of [
    [...officeReadScopes, ...historical],
    [...officeReadScopes.slice(0, -1), 'docx:document:create'],
    [...search, 'synthetic:identity'],
  ]) {
    upstream.scopes = scopes;
    const response = await exchange();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('实际权限超出本次申请范围');
    expect(requests.at(-1)?.scope).toBe(officeReadScopes.join(' '));
    expect((await current()).nativeReadVerified).toBe(false);
    expect((await officeAuthorizationStatus(db, owner)).state).toBe(
      'unverified',
    );
  }
  upstream.scopes = search;
  await expire();
  await refresh((await current()).grantSequence);
  expect((await current()).nativeReadVerified).toBe(false);
  expect((await exchange(search)).status).toBe(200);
  const { grantSequence } = await current();
  upstream.scopes = [...search, 'task:task:read'];
  await expire();
  await refresh(grantSequence);
  expect(requests.at(-1)?.scope).toBe(search.join(' '));
  expect(await current()).toMatchObject({
    nativeReadVerified: false,
    scopes: search,
    grantSequence,
  });
});

test('P3 迟到的续期不能恢复本人核验已失效的资格，旧身份结果也不能撤下新授权', async () => {
  const { exchange, expire, current, refresh } = authorization(async () => {
    expect((await officeAuthorizationStatus(db, owner)).state).toBe(
      'refreshing',
    );
    await rejectNativeIdentity(db, owner, (await current()).grantSequence);
  });
  expect((await exchange(search)).status).toBe(200);
  const { grantSequence } = await current();
  expect((await officeAuthorizationStatus(db, owner)).state).toBe('ready');
  await expire();
  await refresh(grantSequence);
  expect(await current()).toMatchObject({
    grantSequence,
    nativeReadVerified: false,
    refreshUncertainAt: null,
  });
  expect((await officeAuthorizationStatus(db, owner)).state).toBe('unverified');
  expect((await exchange(search)).status).toBe(200);
  await rejectNativeIdentity(db, owner, grantSequence);
  expect((await officeAuthorizationStatus(db, owner)).state).toBe('ready');
});

test('P3 授权状态区分开关、覆盖范围、过期与刷新未确认，查看时不消费凭据', async () => {
  const { exchange, upstream, requests, where } = authorization();
  const status = async () => {
    const result = await run(await enqueue('飞书授权状态'));
    if (!result || result === 'handled') throw new Error('授权状态应直接返回');
    return result.text;
  };
  expect(await status()).toContain('尚未授权');
  upstream.scopes = ['offline_access', 'task:task:read'];
  const result = await exchange();
  const text = await result.text();
  expect(text).toContain('云端执行未开启');
  expect(text).toContain('文档检索权限未获得');
  expect(await status()).toBe(text);
  await db.larkUserConnection.updateMany({
    where,
    data: { refreshUncertainAt: new Date() },
  });
  expect(await status()).toContain('正在确认授权刷新结果');
  await db.larkUserConnection.updateMany({
    where,
    data: { refreshUncertainAt: new Date(Date.now() - 60_000) },
  });
  expect(await status()).toContain('上次刷新结果未确认');
  await db.larkUserConnection.updateMany({
    where,
    data: {
      refreshUncertainAt: null,
      refreshExpiresAt: new Date(Date.now() - 1),
    },
  });
  expect(await status()).toContain('办公连接已过期');
  expect(requests).toHaveLength(1);
});

test('P3 换错人、无读取能力、旧范围失效或服务拒绝时不扩权重试，刷新结果未知时不重放', async () => {
  const { exchange, upstream, requests, current, expire, refresh, where } =
    authorization();
  upstream.openId = 'ou_other';
  expect((await exchange()).status).toBe(400);
  upstream.openId = openId;
  for (const scopes of [['offline_access'], ['search:docs:read']]) {
    upstream.scopes = scopes;
    expect((await exchange()).status).toBe(400);
  }
  for (const code of [20067, 20068]) {
    upstream.failure = code;
    expect((await exchange()).status).toBe(400);
  }
  expect(requests).toHaveLength(5);
  expect(await db.larkUserConnection.count({ where })).toBe(0);
  for (const scopes of [
    ['offline_access'],
    ['search:docs:read'],
    ['offline_access', 'Search:docs:read'],
  ]) {
    const state = await createLarkOAuthState(db, {
      ...owner,
      scopes: search,
      officeRead: true,
    });
    await db.larkOAuthState.updateMany({
      where: { ...where, usedAt: null },
      data: { scopes },
    });
    expect(await consumeLarkOAuthState(db, state, scope)).toBeNull();
  }
  upstream.failure = 0;
  upstream.scopes = search;
  expect((await exchange()).status).toBe(200);
  await expire();
  upstream.failure = 20068;
  const { grantSequence } = await current();
  expect(await refresh(grantSequence)).toBeNull();
  expect((await current()).refreshUncertainAt).not.toBeNull();
  await db.larkUserConnection.updateMany({
    where,
    data: { refreshUncertainAt: new Date(Date.now() - 60_000) },
  });
  expect((await officeAuthorizationStatus(db, owner)).state).toBe('uncertain');
  expect(await refresh(grantSequence)).toBeNull();
  expect(requests).toHaveLength(7);
});
