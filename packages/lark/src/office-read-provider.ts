import { z } from 'zod';
import { createLarkOfficeCli, type OfficeCliResult } from './office-cli';
import type { OfficeQuery } from './office-read-commands';

const maxReadBytes = 128 * 1024;
export class OfficeReadOversize extends Error {}
export function officeQueryBytes(q: OfficeQuery) {
  const op = q.operation.name;
  return op === 'docs +fetch' ||
    op === 'note +transcript' ||
    op === 'task comments list' ||
    (op === 'minutes +detail' && q.flags.get('transcript') === 'true')
    ? maxReadBytes
    : 64 * 1024;
}
const envelope = z.object({
  code: z.literal(0),
  data: z.record(z.string(), z.unknown()),
});
const document = z.object({
  document: z.object({
    content: z.string(),
    title: z.string().optional(),
    document_id: z.string().optional(),
    revision_id: z.union([z.number(), z.string()]).optional(),
  }),
});
const memberList = z.object({
  items: z.array(
    z.object({
      member_type: z.string(),
      member_id: z.string(),
      perm: z.string(),
      perm_type: z.string().optional(),
      type: z.string().optional(),
    }),
  ),
});
// 联系人仅用于身份定位和同名区分，省去签名、邮箱、手机号等与此无关的个人资料。
const people = z.object({
  has_more: z.boolean(),
  users: z.array(
    z.object({
      open_id: z.string().min(1),
      localized_name: z.string(),
      department: z.string(),
      is_activated: z.boolean(),
      is_cross_tenant: z.boolean(),
      has_chatted: z.boolean(),
      p2p_chat_id: z.string(),
    }),
  ),
});

export type OfficeResource = { type: 'docx' | 'sheet'; token: string };
// 表格接口可能在整表、子表或选区分别声明内容被裁剪；分页搜索的 has_more 由上层跟踪。
function clippedSheet(data: unknown, paginated: boolean, depth = 0): boolean {
  if (!data || typeof data !== 'object') return false;
  if (depth > 5) return true;
  if (
    ('truncated' in data && data.truncated === true) ||
    ('is_truncated' in data && data.is_truncated === true) ||
    (!paginated && 'has_more' in data && data.has_more === true)
  )
    return true;
  for (const child of [
    'sheets' in data && data.sheets,
    'ranges' in data && data.ranges,
  ]) {
    if (
      Array.isArray(child) &&
      child.some((item: unknown) => clippedSheet(item, false, depth + 1))
    )
      return true;
  }
  return false;
}

function target(query: OfficeQuery, flag: string) {
  const value = query.flags.get(flag);
  if (!value || !/^[a-zA-Z0-9_-]{1,160}$/.test(value))
    throw new Error('Invalid office read target');
  return value;
}

export function sharedOfficeResource(
  query: OfficeQuery,
  data: unknown,
): OfficeResource | null {
  if (query.operation.name === 'docs +fetch') {
    const parsed = document.safeParse(data);
    const id = target(query, 'doc');
    return parsed.success && parsed.data.document.document_id === id
      ? { type: 'docx', token: id }
      : null;
  }
  if (query.operation.name.startsWith('sheets ')) {
    const id = target(query, 'spreadsheet-token');
    // 部分表格接口只返回选区内容。允许本人读取，但缺少可复核的表格标识时不能将结果发至原群。
    return data &&
      typeof data === 'object' &&
      'spreadsheet_token' in data &&
      data.spreadsheet_token === id
      ? { type: 'sheet', token: id }
      : null;
  }
  // 只有整份文档/普通表格可由群协作者直接证明。检索摘要、消息历史和 Base 行列权限均无此保证。
  return null;
}

async function readJson(response: Response) {
  if (!response.ok || !response.body)
    throw new Error('Office read unavailable');
  const reader = response.body.getReader();
  try {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxReadBytes) {
        await reader.cancel();
        throw new OfficeReadOversize('Office read over budget');
      }
      parts.push(value);
    }
    return envelope.parse(
      JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)),
      ),
    ).data;
  } finally {
    reader.releaseLock();
  }
}

// CLI 默认会为逐字稿和文档中的大块 HTML 生成本地文件。这里按同版 OpenAPI 契约直接读取，
// 只返回本次要求的正文/分段，不让模型提供任意 HTTP 路径、请求体或输出位置。
function documentBody(query: OfficeQuery) {
  const f = query.flags;
  const mode = f.get('scope') ?? 'full';
  const detail = f.get('detail') ?? 'simple';
  const readOption: Record<string, string> = { read_mode: mode };
  for (const name of [
    'start-block-id',
    'end-block-id',
    'keyword',
    'context-before',
    'context-after',
    'max-depth',
  ]) {
    const value = f.get(name);
    if (value) readOption[name.replaceAll('-', '_')] = value;
  }
  return {
    format: f.get('doc-format') ?? 'xml',
    export_option: {
      export_block_id: detail !== 'simple',
      export_style_attrs: detail === 'full',
      export_cite_extra_data: false,
    },
    ...(mode !== 'full' && { read_option: readOption }),
  };
}

export function createOfficeReader(config: {
  appId: string;
  executable: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}) {
  const cli = createLarkOfficeCli({
    appId: config.appId,
    executable: config.executable,
  });
  async function read(
    path: string,
    token: string,
    signal: AbortSignal,
    params?: URLSearchParams,
    body?: object,
  ) {
    if (!token) throw new Error('Office authorization unavailable');
    const url = new URL(`https://open.feishu.cn/open-apis/${path}`);
    if (params) url.search = params.toString();
    return readJson(
      await (config.fetch ?? fetch)(url, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(path.startsWith('drive/') ? 12_000 : 30_000),
        ]),
      }),
    );
  }
  return {
    verified: (signal?: AbortSignal) => cli.verified(false, signal),
    async groupHasAccess(
      resource: OfficeResource,
      chat: string,
      token: string,
      signal: AbortSignal,
    ) {
      if (
        !/^oc_[A-Za-z0-9_-]+$/.test(chat) ||
        !/^[a-zA-Z0-9_-]+$/.test(resource.token)
      )
        return false;
      const data = await read(
        `drive/v1/permissions/${resource.token}/members`,
        token,
        signal,
        new URLSearchParams({ type: resource.type }),
      );
      const members = memberList.parse(data);
      return members.items.some(
        (m) =>
          m.member_type === 'openchat' &&
          m.member_id === chat &&
          (m.perm_type === undefined || m.perm_type === 'single_page') &&
          (m.type === undefined || m.type === 'chat') &&
          ['view', 'edit', 'full_access'].includes(m.perm),
      );
    },
    async execute(
      query: OfficeQuery,
      token: string,
      signal: AbortSignal,
    ): Promise<OfficeCliResult> {
      signal.throwIfAborted();
      const name = query.operation.name;
      const flags = query.flags;
      if (name === 'docs +fetch') {
        const id = target(query, 'doc');
        const data = document.parse(
          await read(
            `docs_ai/v1/documents/${id}/fetch`,
            token,
            signal,
            undefined,
            documentBody(query),
          ),
        );
        if (data.document.document_id && data.document.document_id !== id)
          return { status: 'denied' };
        return { status: 'ok', data };
      }
      if (name === 'minutes +detail' && flags.get('transcript') === 'true') {
        const id = target(query, 'minute-tokens');
        const artifacts = await read(
          `minutes/v1/minutes/${id}/artifacts`,
          token,
          signal,
        );
        const transcript = z.string().min(1).parse(artifacts.transcript);
        return {
          status: 'ok',
          data: {
            minute_token: id,
            transcript,
            ...(flags.get('summary') === 'true' && {
              summary: artifacts.summary,
            }),
            ...(flags.get('todo') === 'true' && {
              todos: artifacts.minute_todos,
            }),
            ...(flags.get('chapter') === 'true' && {
              chapters: artifacts.minute_chapters,
            }),
            ...(flags.get('keyword') === 'true' && {
              keywords: artifacts.keywords,
            }),
          },
        };
      }
      if (name === 'note +transcript') {
        const id = target(query, 'note-id');
        const params = new URLSearchParams({
          format: 'plain_text',
          locale: 'zh_cn',
          page_size: '50',
        });
        const cursor = flags.get('cursor-id');
        if (cursor) params.set('cursor_id', cursor);
        const data = await read(
          `vc/v1/notes/${id}/unified_note_transcript`,
          token,
          signal,
          params,
        );
        const page = z
          .object({
            transcript: z.object({ plain_text: z.string().min(1) }),
            has_more: z.boolean(),
            next_cursor_id: z.union([z.number().int(), z.string()]).optional(),
          })
          .parse(data);
        if (
          page.has_more &&
          (!page.next_cursor_id || String(page.next_cursor_id) === cursor)
        )
          return { status: 'unknown' };
        return { status: 'ok', data: page };
      }
      if (name === 'task comments list') {
        const params = new URLSearchParams({
          resource_type: 'task',
          resource_id: target(query, 'resource-id'),
          page_size: flags.get('page-size') ?? '10',
          user_id_type: 'open_id',
        });
        const cursor = flags.get('page-token');
        if (cursor) params.set('page_token', cursor);
        return {
          status: 'ok',
          data: await read('task/v2/comments', token, signal, params),
        };
      }
      const result = await cli.execute(
        query.args,
        { userAccessToken: token },
        signal,
      );
      if (name.startsWith('sheets ') && result.status === 'ok') {
        const data = result.data;
        if (
          !data ||
          typeof data !== 'object' ||
          Array.isArray(data) ||
          ('spreadsheet_token' in data && !sharedOfficeResource(query, data)) ||
          clippedSheet(data, name === 'sheets +cells-search')
        )
          return { status: 'denied' };
      }
      if (name === 'contact +search-user' && result.status === 'ok')
        return { status: 'ok', data: people.parse(result.data) };
      if (name === 'contact +get-user' && result.status === 'ok') {
        // 未指定目标时 CLI 会返回完整登录资料，检索只需成员定位和消歧信息。
        const person = z.object({
          user: z.object({
            open_id: z.string().optional(),
            user_id: z.string().optional(),
            name: z.string().optional(),
            en_name: z.string().optional(),
            department_name: z.string().optional(),
          }),
        });
        return { status: 'ok', data: person.parse(result.data) };
      }
      return result;
    },
  };
}

export type OfficeReader = ReturnType<typeof createOfficeReader>;
