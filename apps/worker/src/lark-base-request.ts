import { isSafeExecutionSummary } from '@deepauto/contracts';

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
  for (const match of instruction.matchAll(
    /https:\/\/[\w.-]+\/base\/[\w-]+[^\s<>"'，。；、！？）】]*/giu,
  )) {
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
