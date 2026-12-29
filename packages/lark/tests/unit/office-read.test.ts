import { expect, test } from 'bun:test';
import {
  access as exists,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { officeReadScopes } from '@deepauto/contracts';
import { createLarkOAuthProvider } from '../../src/oauth';
import {
  officeCommandHelp,
  officeCommands,
  parseOfficeQuery,
  requiredOfficeScopes,
} from '../../src/office-read-commands';
import {
  createOfficeReader,
  sharedOfficeResource,
} from '../../src/office-read-provider';

function query(...args: string[]) {
  const q = parseOfficeQuery(args);
  if (!q) throw new Error('Expected an allowed read');
  return q;
}

test('会议授权只申请已选的会议信息权限，避免重复申请导致飞书 20027', () => {
  const oauth = createLarkOAuthProvider({
    appId: 'cli_test',
    appSecret: 'synthetic',
    redirectUri: 'https://example.invalid/callback',
  });
  const url = new URL(oauth.authorizationUrl('synthetic', officeReadScopes));
  const requested = url.searchParams.get('scope')?.split(' ') ?? [];
  expect(requested).not.toContain('vc:meeting:readonly');
  const detail = query('vc', '+detail', '--meeting-ids=123456789');
  expect(requiredOfficeScopes(detail, requested)).toEqual([
    'vc:meeting.meetingevent:read',
    'vc:record:readonly',
  ]);
  expect(requiredOfficeScopes(detail, ['vc:record:readonly'])).toBeNull();
  expect(
    requiredOfficeScopes(detail, ['vc:meeting.meetingevent:read']),
  ).toBeNull();
  expect(
    requiredOfficeScopes(query('vc', '+search', '--query=例会'), requested),
  ).toEqual(['vc:meeting.search:read']);
});

test('模型只能选择已登记的只读操作，身份、脚本、全局参数、文件输入输出都不能由模型指定', () => {
  for (const args of [
    ['api', 'GET', '/open-apis/im/v1/messages'],
    ['auth', 'login'],
    ['task', '+complete'],
    ['im', '+messages-send'],
    ['minutes', '+apply-permission'],
    ['docs', '+fetch', '--doc', '../local'],
    ['drive', '+search', '--query=@file'],
    ['drive', '+search', '--query=one', '--query=two'],
    ['im', '+chat-messages-list', '--chat-id=oc_demo', '--download-resources'],
    ['task', 'tasks', 'get', '--params=@file'],
    ['task', '+get-my-tasks', '--as=bot'],
    ['task', '+search', '--page-all'],
    [
      'base',
      '+record-list',
      '--table-id=tblDemo',
      '--base-token=appDemo',
      '--filter-json=@file',
    ],
    [
      'base',
      '+record-list',
      '--table-id=tblDemo',
      '--base-token=appDemo',
      '--limit=700',
    ],
    [
      'base',
      '+record-list',
      '--table-id=tblDemo',
      '--base-token=appDemo',
      '--output=demo',
    ],
    ['note', '+transcript', '--note-id=noteDemo', '--output=demo'],
    ['im', '+messages-search', '--query', '--as=bot'],
    ['docs', '+fetch', '--doc=https://example.invalid/docx/docDemo'],
    ['docs', '+fetch', '--doc=docDemo', '--scope=keyword'],
    ['docs', '+fetch', '--doc=docDemo', '--start-block-id=one'],
    ['docs', '+fetch', '--doc=docDemo', '--scope=range'],
    [
      'docs',
      '+fetch',
      '--doc=docDemo',
      '--scope=section',
      '--start-block-id=../one',
    ],
    ['minutes', '+detail', '--minute-tokens=first,second', '--transcript'],
  ])
    expect(parseOfficeQuery(args)).toBeNull();
  for (const op of officeCommands) {
    for (const flag of [
      '--as=bot',
      '--format=json',
      '--help',
      '--profile=other',
      '--jq=.',
      '--dry-run',
      '--output=demo',
    ]) {
      expect(parseOfficeQuery([...op.name.split(' '), flag])).toBeNull();
    }
  }
  const normalized = query(
    'im',
    '+messages-search',
    '--query',
    '项目 进展',
    '--chat-type=p2p',
  );
  expect(normalized.args).toEqual([
    'im',
    '+messages-search',
    '--query=项目 进展',
    '--chat-type=p2p',
    '--no-reactions',
    '--page-size=10',
  ]);
  expect(sharedOfficeResource(normalized, {})).toBeNull();
  expect(requiredOfficeScopes(normalized, ['im:chat:readonly'])).toBeNull();
  expect(requiredOfficeScopes(normalized, officeReadScopes)).toEqual([
    'search:message',
    'im:message:readonly',
  ]);
  const groupOnly = ['search:message', 'im:message.group_msg:get_as_user'];
  const chat = query('im', '+chat-messages-list', '--chat-id=oc_unknown');
  expect(requiredOfficeScopes(chat, groupOnly)).toBeNull();
  expect(officeCommandHelp('im +chat-messages-list')).toMatchObject([
    { exactlyOneOf: ['chat-id', 'user-id'] },
  ]);
  expect(officeCommandHelp('api')).toEqual([]);
  expect(query('task', '+search', '--query=项目').args).toContain(
    '--page-limit=1',
  );
  expect(
    parseOfficeQuery(['task', '+search', '--query=项目', '--page-limit=2']),
  ).toBeNull();
  expect(requiredOfficeScopes(normalized, groupOnly)).toBeNull();
  expect(
    requiredOfficeScopes(
      query('im', '+messages-search', '--chat-type=group', '--query=demo'),
      groupOnly,
    ),
  ).toEqual(groupOnly);
  expect(
    requiredOfficeScopes(
      query('im', '+messages-mget', '--message-ids=om_demo'),
      groupOnly,
    ),
  ).toBeNull();
  expect(
    parseOfficeQuery(['im', '+messages-search', '--chat-type=other']),
  ).toBeNull();
  const messages = query('im', '+chat-messages-list', '--user-id=ou_Peer');
  expect(
    requiredOfficeScopes(messages, ['im:message.group_msg:get_as_user']),
  ).toBeNull();
  const detail = query(
    'minutes',
    '+detail',
    '--minute-tokens',
    'minuteExample',
    '--transcript',
  );
  expect(requiredOfficeScopes(detail, ['minutes:minutes:readonly'])).toBeNull();
  expect(
    requiredOfficeScopes(detail, [
      'minutes:minutes:readonly',
      'minutes:minutes.artifacts:read',
    ]),
  ).toHaveLength(2);
});

test('凭据只进入独立的用户 CLI 环境，拒绝错误身份及超出预算的结果', async () => {
  const root = await mkdtemp(join(tmpdir(), 'deepauto-office-test-'));
  const executable = join(root, 'office-test');
  const access = crypto.randomUUID();
  try {
    await writeFile(
      executable,
      `#!${process.execPath}
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('lark-cli version 1.0.98');process.exit(0);}
if(args.includes('--query=wait')){
 await Bun.write(${JSON.stringify(join(root, 'started'))},process.cwd());
 await Bun.sleep(60000);
}
const env=process.env;
const safe=env.LARKSUITE_CLI_APP_ID==='cli_test'&&env.LARKSUITE_CLI_STRICT_MODE==='user'&&env.LARKSUITE_CLI_USER_ACCESS_TOKEN&&
  env.LARKSUITE_CLI_CONFIG_DIR===env.HOME&&!env.LARKSUITE_CLI_APP_SECRET&&!env.DATABASE_URL&&!args.join(' ').includes(env.LARKSUITE_CLI_USER_ACCESS_TOKEN)&&
  args.slice(-3).join(' ')==='--as user --format=json';
if(!safe)process.exit(1);
if(args[0]==='sheets'){
  const spreadsheet_token=args.includes('--sheet-id=other')?'other':args.includes('--sheet-id=missing')?undefined:'book';
  const truncated=args.includes('--sheet-id=clipped');
  console.log(JSON.stringify({ok:true,identity:'user',data:{spreadsheet_token,sheets:[{ranges:[{truncated}]}]}}));
  process.exit(0);
}
if(args[0]==='contact') {
  console.log(JSON.stringify({ok:true,identity:'user',data:{has_more:false,users:[{open_id:'ou_demo',localized_name:'测试',department:'合成',is_activated:true,is_cross_tenant:false,has_chatted:true,p2p_chat_id:'oc_demo',email:'private@example.invalid',signature:'secret-profile'}]}}));
  process.exit(0);
}
if(args[0]==='im') {
  console.log(JSON.stringify({ok:true,identity:'user',data:{chats:[]},meta:{pagination:{complete:false,next_token:'page2',pages:1,items:0},rollback:'not-for-model'}}));
  process.exit(0);
}
console.log(JSON.stringify({ok:true,identity:args.includes('--query=bad')?'bot':'user',data:{query:args.includes('--query=large')?'x'.repeat(70000):'ok',dir:env.HOME}}));
`,
      { mode: 0o700 },
    );
    const reader = createOfficeReader({ appId: 'cli_test', executable });
    expect(await reader.verified()).toBe(true);
    const run = (word: string) =>
      reader.execute(
        query('drive', '+search', `--query=${word}`),
        access,
        AbortSignal.timeout(5000),
      );
    const [a, b] = await Promise.all([run('first'), run('second')]);
    if (a.status !== 'ok' || b.status !== 'ok')
      throw new Error('CLI test failed');
    expect(a.data).not.toEqual(b.data);
    expect(a.data).toMatchObject({ query: 'ok' });
    expect(await run('bad')).toEqual({
      status: 'unknown',
      identityMismatch: true,
    });
    expect((await run('large')).status).toBe('oversize');
    const controller = new AbortController();
    const pending = reader.execute(
      query('drive', '+search', '--query=wait'),
      access,
      controller.signal,
    );
    const started = join(root, 'started');
    for (let n = 0; n < 120 && !(await Bun.file(started).exists()); n++)
      await Bun.sleep(20);
    controller.abort();
    expect(await pending).toEqual({ status: 'aborted' });
    const dir = await readFile(started, 'utf8');
    expect(dir).toContain('deepauto-office-user-');
    await expect(exists(dir)).rejects.toThrow();
    for (const sheet of ['other', 'clipped', 'missing', 'complete']) {
      const request = query(
        'sheets',
        '+cells-get',
        '--spreadsheet-token=book',
        `--sheet-id=${sheet}`,
        '--range=A1:B2',
      );
      const cells = await reader.execute(
        request,
        access,
        AbortSignal.timeout(5000),
      );
      expect(cells.status).toBe(
        ['complete', 'missing'].includes(sheet) ? 'ok' : 'denied',
      );
      if (cells.status === 'ok')
        expect(sharedOfficeResource(request, cells.data)).toEqual(
          sheet === 'complete' ? { type: 'sheet', token: 'book' } : null,
        );
    }
    const contacts = await reader.execute(
      query('contact', '+search-user', '--query=测试'),
      access,
      AbortSignal.timeout(5000),
    );
    expect(contacts).toMatchObject({
      status: 'ok',
      data: { users: [{ open_id: 'ou_demo', localized_name: '测试' }] },
    });
    expect(JSON.stringify(contacts)).not.toContain('private@example.invalid');
    expect(JSON.stringify(contacts)).not.toContain('secret-profile');
    const groups = await reader.execute(
      query('im', '+chat-list'),
      access,
      AbortSignal.timeout(5000),
    );
    expect(groups).toEqual({
      status: 'ok',
      data: { chats: [] },
      pagination: { complete: false, next_token: 'page2' },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('仅原群的直接协作者证明有效，逐字稿只读内存并且不回显未请求的内容', async () => {
  const access = crypto.randomUUID();
  const signal = AbortSignal.timeout(3000);
  const urls: URL[] = [];
  let payload: unknown = {
    items: [{ member_type: 'openchat', member_id: 'oc_demo', perm: 'view' }],
  };
  const reader = createOfficeReader({
    appId: 'app',
    executable: '/does/not/run',
    fetch: async (url, init) => {
      if (
        new Headers(init?.headers).get('authorization') !==
          `Bearer ${access}` ||
        init?.redirect !== 'error'
      )
        throw new Error('Unexpected provider request');
      urls.push(new URL(String(url)));
      return Response.json({ data: payload, code: 0 });
    },
  });
  const doc = query('docs', '+fetch', '--doc=docDemo');
  expect(
    sharedOfficeResource(doc, { document: { content: '测试' } }),
  ).toBeNull();
  const resource = sharedOfficeResource(doc, {
    document: { document_id: 'docDemo', content: '测试' },
  });
  if (!resource) throw new Error('Missing proof target');
  expect(await reader.groupHasAccess(resource, 'oc_demo', access, signal)).toBe(
    true,
  );
  expect(
    await reader.groupHasAccess(resource, 'oc_other', access, signal),
  ).toBe(false);
  payload = {
    items: [{ member_type: 'openid', member_id: 'oc_demo', perm: 'edit' }],
  };
  expect(await reader.groupHasAccess(resource, 'oc_demo', access, signal)).toBe(
    false,
  );
  payload = { transcript: '测试转写', summary: '不请求' };
  const minute = query(
    'minutes',
    '+detail',
    '--minute-tokens=xyz',
    '--transcript',
  );
  expect(await reader.execute(minute, access, signal)).toEqual({
    status: 'ok',
    data: { minute_token: 'xyz', transcript: '测试转写' },
  });
  expect(urls.at(-1)?.pathname).toBe(
    '/open-apis/minutes/v1/minutes/xyz/artifacts',
  );
  payload = {
    transcript: { plain_text: '测试会议' },
    has_more: true,
    next_cursor_id: 3,
  };
  const note = query('note', '+transcript', '--note-id=abc', '--cursor-id=2');
  expect((await reader.execute(note, access, signal)).status).toBe('ok');
  expect(urls.at(-1)?.searchParams.get('cursor_id')).toBe('2');
  payload = { document: { document_id: 'other', content: '其他资料' } };
  expect((await reader.execute(doc, access, signal)).status).toBe('denied');
  payload = { document: { content: 'x'.repeat(130 * 1024) } };
  await expect(reader.execute(doc, access, signal)).rejects.toThrow(
    'over budget',
  );
});
