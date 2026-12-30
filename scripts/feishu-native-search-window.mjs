// 仅供非生产验收入口使用。每次先由入口验证 OIDC 和当前试点的人员、消息、私聊、授权及执行绑定。
// 每个已核实的执行独占一个实例。forward 始终交回原 Gateway 重新鉴权，不签发或解析身份。
import { approvedSearchFolder } from '../.github/scripts/feishu-native-search-acceptance.mjs';
import {
  codexFeishuNativeClaimSchema,
  codexFeishuNativeReadSchema,
} from '../packages/contracts/src/codex-feishu.ts';

export function acceptsSearchMessage(instruction, folderDigest) {
  return approvedSearchFolder(instruction, folderDigest) !== null;
}

const denied = () => new Response(null, { status: 403 });

async function claimBody(request) {
  const declared = request.headers.get('content-length');
  if (
    declared !== null &&
    (!/^[1-9][0-9]{0,3}$/.test(declared) || Number(declared) > 1024)
  )
    return null;
  const body = request.clone().body;
  if (!body) return null;
  const bytes = new Uint8Array(1024);
  let size = 0;
  for await (const part of body) {
    if (size + part.byteLength > bytes.length) return null;
    bytes.set(part, size);
    size += part.byteLength;
  }
  if (declared !== null && Number(declared) !== size) return null;
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)),
    );
  } catch {
    return null;
  }
}

export function nativeSearchWindow({
  executionId,
  attemptId,
  workflowSha,
  folderDigest,
}) {
  if (
    ![executionId, attemptId].every(
      (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id),
    ) ||
    typeof workflowSha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(workflowSha) ||
    typeof folderDigest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(folderDigest)
  )
    throw new Error('缺少验收绑定');
  const prefix = `/github/actions/executions/${executionId}/`;
  let phase = 'new';
  let nextPage = 0;
  let pendingPage = 0;
  return async function handle(request, proof, forward) {
    const { pathname } = new URL(request.url);
    if (
      request.method !== 'POST' ||
      !pathname.startsWith(prefix) ||
      proof?.feishu?.native?.workflowSha !== workflowSha ||
      proof.externalRunAttempt !== 1
    )
      return denied();
    const step = pathname.slice(prefix.length);
    if (step === 'bootstrap') {
      if (phase !== 'new') return denied();
      phase = 'starting';
      const response = await forward(request);
      if (!response.ok) return response;
      const boot = await response.json();
      if (
        phase !== 'starting' ||
        boot.executionId !== executionId ||
        boot.attemptId !== attemptId ||
        Object.hasOwn(boot, 'searchAcceptance')
      )
        return denied();
      phase = 'active';
      nextPage = 1;
      return Response.json(
        { ...boot, searchAcceptance: { version: 1, folderDigest } },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    if (phase !== 'active') return denied();
    if (step === 'native/responses') return forward(request);
    if (step === 'callback') {
      phase = 'closed';
      return forward(request);
    }
    if (step !== 'native/claim') return denied();
    const body = await claimBody(request);
    if (phase !== 'active' || !body || body.attemptId !== attemptId)
      return denied();
    if (['context', 'control', 'delivery'].includes(body.action))
      return forward(request);
    if (body.action === 'read_finished') {
      if (
        !pendingPage ||
        body.command !== 'drive +search' ||
        !codexFeishuNativeReadSchema.safeParse(body).success
      )
        return denied();
      const page = pendingPage;
      pendingPage = 0;
      const response = await forward(request);
      if (response.ok && page === 1 && body.outcome === 'RETURNED') {
        const receipt = await response.clone().json();
        if (receipt.status === 'accepted') nextPage = 2;
      }
      return response;
    }
    // 页序只证明受信 Runner 已进入验收分支。未加载检查的旧脚本和普通领取都不能通过。
    const { searchAcceptancePage, ...claim } = body;
    if (
      !nextPage ||
      searchAcceptancePage !== nextPage ||
      claim.action !== 'user' ||
      !codexFeishuNativeClaimSchema.safeParse(claim).success
    )
      return denied();
    nextPage = 0;
    const headers = new Headers(request.headers);
    headers.delete('content-length');
    const response = await forward(
      new Request(request.url, {
        method: 'POST',
        headers,
        signal: request.signal,
        body: JSON.stringify(claim),
      }),
    );
    // HTTP 成功也可能没有可用身份。只等原 Gateway 绑定并确认读取回执，不打开凭据响应。
    if (response.ok) pendingPage = searchAcceptancePage;
    return response;
  };
}
