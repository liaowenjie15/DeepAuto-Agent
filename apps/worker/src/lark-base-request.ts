import { isSafeExecutionSummary } from '@deepauto/contracts';
import {
  baseId,
  type FeedbackBaseTarget,
  feedbackBaseTarget,
} from '@deepauto/lark';

export const baseMention = /多维表格|数据表|\/base\/|\b(?:base|bitable)\b/iu;
export const feishuBaseMention =
  /多维表格|飞书\s*(?:数据表|base)|\bbitable\b/iu;
const create = /创建|新建|建一个|新增|添加|加一[个张列]|\b(?:create|add)\b/iu;
const explicitStructure =
  /多维表格|数据表|新[表列]|[一这][张列]|字段|\b(?:base|table|fields?|columns?)\b/iu;
const query =
  /分析|统计|聚合|分组|汇总|总数|多少|筛选|查找|搜索|排序|排名|最高|最低|最多|最少|\b(?:top\s*\d+|analy[sz]e|aggregate|filter|sort|count|search)\b/iu;
export const negatedBaseOperation =
  /(?:不要|请勿|禁止|不需要|无需|别)(?:帮我|直接|自动|实际)?\s*(?:创建|新建|新增|添加|建表|分析|统计|读取|查看)|\b(?:do not|don't|never)\s+(?:create|add|read|analyze|query)\b/iu;
export const deferredBaseWrite =
  /(?:不要|请勿|禁止|先别|暂不|不需要|无需|先不|不)(?:先|直接|自动|实际)?\s*(?:执行|提交|动手|创建|写入)|(?:先|只|仅)(?:讨论|预览|设计|给(?:出)?方案|出方案|看方案)|暂缓|\b(?:do not execute|draft only|preview only)\b/iu;
const otherResource =
  /\/(?:docx|doc|wiki|sheets)\/|\b(?:document|doc)[_\s-]?id\s*[:=]|\b(?:doc|dox)[A-Za-z0-9_-]{5,125}\b/iu;
const baseLink =
  /https:\/\/[\w.-]+\/base\/[\w-]+[^\s<>"'，。；、！？）】」』]*/giu;

export function baseIntent(instruction: string) {
  if (negatedBaseOperation.test(instruction)) return undefined;
  const text = instruction.replace(/https?:\/\/[^\s<>]+/giu, ' ');
  const createStructure =
    create.test(text) &&
    explicitStructure.test(text) &&
    !/(?:新增|创建|添加|加|新建)\s*(?:一[条行笔])?\s*记录|\b(?:create|add)\s+(?:a\s+)?record\b/iu.test(
      text,
    );
  if (createStructure && baseMention.test(instruction))
    return 'structure' as const;
  if (baseMention.test(instruction) && query.test(text))
    return 'query' as const;
}

export function isBaseDraftFollowup(instruction: string) {
  return (
    /^\/base(?:\s|$)/iu.test(instruction.trim()) ||
    /^(?:确认(?:创建|执行)?|继续(?:创建|执行)?|取消(?:建表)?)(?:\s*[vV]\d+)?[。！!]?$/u.test(
      instruction.trim(),
    ) ||
    /^建表状态$/u.test(instruction.trim()) ||
    /^[\p{L}\p{N} ]{1,16}(?:[、，,][\p{L}\p{N} ]{1,16}){1,8}[。！!]?$/u.test(
      instruction.trim(),
    ) ||
    (!otherResource.test(instruction) &&
      /字段|主列|主字段|负责人|截止日期|状态|选项|单选|多选|单人|多人|数字|文本|复选框|精确到|日期|column|field|primary/iu.test(
        instruction,
      ))
  );
}

export function baseRequestTarget(instruction: string) {
  const targets = new Map<
    string,
    { appToken: string; tableId?: string; url: string }
  >();
  for (const match of instruction.matchAll(baseLink)) {
    const url = URL.parse(match[0]);
    if (
      !url ||
      (url.hostname !== 'feishu.cn' && !url.hostname.endsWith('.feishu.cn'))
    ) {
      return { error: '请提供飞书多维表格的完整链接。' };
    }
    const appToken = /^\/base\/([\w-]{8,128})\/?$/u.exec(url.pathname)?.[1];
    const ids = url.searchParams.getAll('table');
    if (
      !appToken ||
      ids.length > 1 ||
      (ids.length && !/^tbl[\w-]{5,125}$/u.test(ids[0] ?? ''))
    ) {
      return {
        error:
          '请提供有效的 Base 链接。指定数据表时，链接应包含唯一的 table= 参数。',
      };
    }
    const tableId = ids[0];
    targets.set(`${appToken}/${tableId ?? ''}`, {
      appToken,
      tableId,
      url: `${url.origin}/base/${appToken}`,
    });
  }
  if (targets.size > 1 || (targets.size && otherResource.test(instruction))) {
    return {
      error:
        '本次只能操作一个明确指定的飞书 Base 或数据表。请保留一个目标后重发。',
    };
  }
  if (/\/base\//iu.test(instruction) && !targets.size) {
    return { error: '请提供飞书多维表格的完整链接。' };
  }
  return { target: targets.values().next().value };
}

export function larkBaseFieldTableFromUrl(value: string) {
  const url = URL.parse(value);
  const { target } = baseRequestTarget(value);
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    /\s/u.test(value) ||
    !target?.tableId ||
    url.origin + url.pathname.replace(/\/$/u, '') !== target.url
  )
    return;
  return {
    appToken: target.appToken,
    tableId: target.tableId,
    url: target.url + '?table=' + encodeURIComponent(target.tableId),
  };
}

export type FeedbackBaseLink = {
  target?: FeedbackBaseTarget;
  shareToken?: string;
};

// 反馈必须精确到记录。普通私聊按数据表去重，会合并同表的不同记录。
export function parseFeedbackBaseLink(
  text: string,
): FeedbackBaseLink | 'invalid' | 'ambiguous' | undefined {
  let target: FeedbackBaseTarget | undefined;
  let shareToken: string | undefined;
  for (const [raw] of text.matchAll(
    /(?:[a-z][\w+.-]{0,15}:\/\/|feishu\.cn\/)[^\s<>"'\x60，。！？；、（）【】《》「」『』()[\]]+/giu,
  )) {
    const value = raw.replace(/[.,;!?]+$/u, '');
    const address = value.replace(/^[a-z][\w+.-]*:\/\//iu, '');
    const host = address.split(/[/?#]/u, 1)[0];
    // 其他站点也有 /base/ 或 /record/ 路径。只有飞书地址或带记录坐标的仿冒地址才拦截。
    if (
      !host ||
      (!/feishu\.cn/iu.test(host) && !/[?&](?:table|record)=/iu.test(value))
    )
      continue;
    if (
      !/^[^/?#]+\/(?:base|record|share\/base)(?:[/?#]|$)/iu.test(address) &&
      !/^[^/?#]+\/(?:wiki|app)\/[^?#]+[?#].*\b(?:table|record)=/iu.test(address)
    )
      continue;
    const url = URL.parse(value);
    const path =
      /^https:\/\/(?:[a-z0-9-]+\.)*feishu\.cn\/(base|record)\/([\w-]+)\/?(?:\?[^#\\]*)?$/iu.exec(
        value,
      );
    if (
      !url ||
      !path?.[2] ||
      !baseId.safeParse(path[2]).success ||
      /:\/\//u.test(url.search)
    )
      return 'invalid';
    const tables = url.searchParams.getAll('table');
    const records = url.searchParams.getAll('record');
    if (path[1] === 'record') {
      if (tables.length || records.length) return 'invalid';
      if (shareToken && shareToken !== path[2]) return 'ambiguous';
      shareToken = path[2];
      continue;
    }
    if (path[1] !== 'base' || tables.length !== 1 || records.length !== 1)
      return 'invalid';
    const parsed = feedbackBaseTarget.safeParse({
      appToken: path[2],
      tableId: tables[0],
      recordId: records[0],
    });
    if (!parsed.success) return 'invalid';
    if (
      target &&
      (target.appToken !== parsed.data.appToken ||
        target.tableId !== parsed.data.tableId ||
        target.recordId !== parsed.data.recordId)
    )
      return 'ambiguous';
    target = parsed.data;
  }
  if (target || shareToken) return { target, shareToken };
}

const quotedName =
  /「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)"|《([^》]+)》/gu;
const plainName = /^[\p{L}\p{N}_ -]{1,100}$/u;
const fieldOperation =
  /(?:新增|添加|加(?=\s*(?:一[个列]|列))|(?:新建|创建)(?!\s*(?:[之以]?[前后]|时|完成|完后)))([^，,。！？!?；;\n]{0,128}?)字段/gu;
const tableReference =
  /(?:[这该此](?:[个张份])?|当前)\s*(?:飞书\s*)?(?:多维表格|数据表|表|Base)/iu;
const tableReferencePrefix = new RegExp(
  `^${tableReference.source}(?:\\s+|$)`,
  'iu',
);
const tableReferenceSuffix = new RegExp(
  `(?:\\s+|(?<=[」』”"》]))${tableReference.source}$`,
  'iu',
);
const spokenBaseSuffix = /这个飞书多维表格$/u;
const trailingModifier =
  /^(?:请|麻烦|谢谢|感谢|辛苦|拜托|劳驾|有劳|你好|尽快|就好|即可|可以吗|吧|哈|哦|啦|啊)|^(?:今天|明天|后天|现在|马上|稍后|[上下这](?:周|个月)|本周|[上中下]午|今晚|明早)$/u;
const fieldGuide =
  '请带上目标重发完整指令，例如「给『动态回执验收』新增一个叫『验收备注』的文本字段」，也可以附上带 table= 的飞书链接。';

function fieldRequestName(raw: string): string | undefined {
  const text = raw.trim();
  const quote = [...text.matchAll(quotedName)][0];
  const value =
    quote?.[0] === text ? quote.slice(1).find(Boolean)?.trim() : text;
  if (
    value &&
    (quote?.[0] === text || plainName.test(value)) &&
    value.length <= 100 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
    safeBaseModelData(value)
  )
    return value;
}

function inlineBaseLinkNames(instruction: string, target: string) {
  const [link, extraLink] = instruction.matchAll(baseLink);
  if (link?.index === undefined || extraLink) return;

  const beforeLink = instruction.slice(0, link.index);
  const afterLink = instruction.slice(link.index + link[0].length);
  if (
    !/[ \t]$/u.test(beforeLink) ||
    !beforeLink.trimEnd().endsWith(target) ||
    !/^(?:\s+|\s*[，,]\s*)(?:新增|添加|新建|创建|加)/u.test(afterLink) ||
    /https?:\/\//iu.test(beforeLink + afterLink)
  )
    return;

  // Feishu flattens an inline link to its title followed by its href.
  const parts = /^(.+?)这个飞书多维表格[ \t]+(.+)$/u.exec(target);
  const baseName = parts && fieldRequestName(parts[1]!);
  const label = parts && fieldRequestName(parts[2]!);
  if (baseName && label) return { baseName, label };
}

export function parseLarkBaseFieldRequest(instruction: string) {
  const withoutLinks = instruction.replace(baseLink, ' ');
  const action = withoutLinks.replace(quotedName, ' ');
  if (
    ![...action.matchAll(fieldOperation)].some(
      ([, object]) => !baseMention.test(object ?? ''),
    )
  )
    return;
  if (
    deferredBaseWrite.test(action) ||
    negatedBaseOperation.test(action) ||
    /怎么|如何|怎样|方案|步骤|示例|举例|例子|例如|假如|如果|先别|先不|暂不|不能|不许|不得|别|勿|不要|等.+再/u.test(
      action,
    )
  )
    return { reply: '新增字段需要明确的目标、字段名和类型。' + fieldGuide };
  if (Buffer.byteLength(instruction) > 4_096 || !safeBaseModelData(instruction))
    return { reply: fieldGuide };

  const link = baseRequestTarget(instruction);
  if (link.error) return { reply: link.error + fieldGuide };
  if (link.target && !link.target.tableId)
    return { reply: '请发包含 table= 的数据表链接。' + fieldGuide };
  if (!link.target && /https?:\/\//iu.test(instruction))
    return { reply: fieldGuide };

  const text = withoutLinks
    .trim()
    .replace(/^(?:(?:请|帮我|麻烦(?:你)?|现在|直接)[\s，,]*)+/u, '')
    .replace(/[\s。！!]+$/u, '');
  const parsed =
    /^(?:(?:给|为|在)\s*(.*?)\s*[，,]?\s*)?(?:新增|添加|新建|创建|加)\s*(?:一个\s*)?(名为|叫做|叫)?\s*(.+?)字段(?:[。！!]?\s+(.+))?$/su.exec(
      text,
    );
  if (!parsed) return { reply: fieldGuide };

  const [, rawTarget = '', namingPhrase, definition = '', rawLabel] = parsed;
  const definitionText = definition.trim();
  const quote = [...definitionText.matchAll(quotedName)][0];
  const quoted = quote?.index === 0 ? quote[0] : undefined;
  const quotedSuffix = quoted ? definitionText.slice(quoted.length).trim() : '';
  const unquotedText =
    !quoted && /^(\S+?)(?:\s*的\s*|\s+)文本$/u.exec(definitionText);
  const explicitText = quoted
    ? /^(?:的\s*)?文本$/u.test(quotedSuffix)
    : Boolean(unquotedText && namingPhrase);
  const rawField = quoted ?? (unquotedText ? unquotedText[1]! : definitionText);
  const name = fieldRequestName(rawField);
  if (
    !name ||
    !isSafeBaseFieldName(name) ||
    (quoted && quotedSuffix !== '' && quotedSuffix !== '的' && !explicitText) ||
    (!quoted &&
      ((!namingPhrase && rawField === '文本') ||
        /\s|字段|(?:[一两二三四五六七八九十多几数百千万0-9]+个)|(?:新增|添加|创建|新建)|以及|和|或|并且|同时/u.test(
          rawField,
        ) ||
        (unquotedText && !namingPhrase)))
  )
    return { reply: '请只提供一个明确的字段名。' + fieldGuide };

  const literalTarget = rawTarget.trim();
  const nested =
    /^((?:「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+"|《[^》]+》))\s*(?:里(?:的)?|中的|下的)\s*(.+)$/u.exec(
      literalTarget,
    );
  const inlineNames =
    link.target?.tableId && !nested
      ? inlineBaseLinkNames(instruction, literalTarget)
      : undefined;
  const baseTarget = nested?.[1] ?? literalTarget;
  const targetWithSuffix = baseTarget.replace(tableReferencePrefix, '');
  const suffix = tableReferenceSuffix.exec(targetWithSuffix)?.[0];
  const namedTarget = targetWithSuffix.replace(tableReferenceSuffix, '').trim();
  const hasSpokenBaseSuffix = spokenBaseSuffix.test(namedTarget);
  const target = namedTarget.replace(spokenBaseSuffix, '').trim();
  const baseName = fieldRequestName(target);
  const tableName = nested ? fieldRequestName(nested[2]!) : undefined;
  const labelText = rawLabel?.trim();
  const label = labelText ? fieldRequestName(labelText) : undefined;
  const quotedLabel = labelText?.match(quotedName)?.[0] === labelText;
  if (
    (nested && (!baseName || !tableName)) ||
    (rawLabel &&
      (!label ||
        (!link.target &&
          (target ||
            (!quotedLabel &&
              (!literalTarget || trailingModifier.test(label))))))) ||
    (target && !baseName && !inlineNames)
  )
    return { reply: fieldGuide };

  const lookupName = baseName ?? (link.target ? undefined : label);
  if (!link.target && !lookupName)
    return { reply: '请补充所属 Base 的名称或数据表链接。' + fieldGuide };
  return {
    request: {
      link: link.target,
      baseName: lookupName,
      literalBaseName:
        baseName &&
        (!link.target || hasSpokenBaseSuffix) &&
        baseTarget !== target
          ? fieldRequestName(baseTarget)
          : undefined,
      baseNameOnly:
        hasSpokenBaseSuffix || /多维表格|\bBase\b/iu.test(suffix ?? ''),
      tableName,
      label: link.target ? label : undefined,
      inlineNames,
      name,
      type: explicitText ? ('text' as const) : undefined,
    },
  };
}

export type LarkBaseFieldRequest = NonNullable<
  NonNullable<ReturnType<typeof parseLarkBaseFieldRequest>>['request']
>;
const privateBaseKey =
  /(?:^|[_\s-])(?:token|refresh.token|access.token|secret|password|authorization|credential|api.key|private.key|database.url|connection.string)(?:$|[_\s-])|密码|密钥|凭据|访问令牌|刷新令牌|连接字符串/iu;

export function isSafeBaseFieldName(name: string): boolean {
  const separated = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return !privateBaseKey.test(separated) && isSafeExecutionSummary(name);
}

export function safeBaseModelData(value: unknown): boolean {
  if (typeof value === 'string') {
    return (
      isSafeExecutionSummary(value) &&
      !/\b(?:sk-|gh[ousr]_)[\w-]{12,}|(?:密码|密钥|令牌|凭据)\s*[:：=]\s*\S+|\beyJ[\w-]{5,}\.[\w-]+\.[\w-]*\b/iu.test(
        value,
      )
    );
  }
  if (Array.isArray(value)) return value.every(safeBaseModelData);
  if (value && typeof value === 'object') {
    return Object.entries(value).every(
      ([key, field]) => isSafeBaseFieldName(key) && safeBaseModelData(field),
    );
  }
  return true;
}
