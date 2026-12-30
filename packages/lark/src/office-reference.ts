import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { officeCommandHelp, officeCommands } from './office-read-commands';

const reference = /^lark-([a-z-]+)\/(?:SKILL\.md|references\/[a-z0-9_-]+\.md)$/;
const skills = new Set([
  'shared',
  'doc',
  'wiki',
  'drive',
  'base',
  'sheets',
  'im',
  'vc',
  'note',
  'minutes',
  'calendar',
  'task',
  'contact',
  'workflow-meeting-summary',
  'workflow-standup-report',
]);
const domains = new Set(
  officeCommands.map(({ name }) => name.split(' ', 1)[0]),
);

export const officeReferenceTools = {
  read_skill: {
    description: `Read lark-<skill>/SKILL.md or a linked lark-<skill>/references/*.md guide, e.g. lark-doc/SKILL.md. Available skills: ${[...skills].join(', ')}.`,
    inputSchema: z.strictObject({
      path: z.string().min(1).max(160).regex(reference),
    }),
  },
  cli_help: {
    description: `List registered read commands and flags by domain or command, e.g. docs or docs +fetch. Available domains: ${[...domains].join(', ')}.`,
    inputSchema: z.strictObject({
      command: z
        .string()
        .min(1)
        .max(80)
        .regex(/^[a-z][a-z0-9-]*(?: \+?[a-z][a-z0-9_.-]*){0,3}$/),
    }),
  },
};

export const officeReferenceCall = z.discriminatedUnion('name', [
  z.strictObject({
    name: z.literal('read_skill'),
    arguments: officeReferenceTools.read_skill.inputSchema,
  }),
  z.strictObject({
    name: z.literal('cli_help'),
    arguments: officeReferenceTools.cli_help.inputSchema,
  }),
]);

// 本地检索和远端技术咨询共用项目打包的说明。此入口不接收身份、凭据或可执行命令。
export async function readOfficeReference(
  call: z.infer<typeof officeReferenceCall>,
) {
  if (call.name === 'cli_help')
    return officeCommandHelp(call.arguments.command);
  const text = await officeSkill(call.arguments.path);
  return text ? { text } : { status: 'unavailable' };
}

const skillRoot = fileURLToPath(
  new URL('../../../.agents/skills/', import.meta.url),
);
async function officeSkill(path: string) {
  const domain = reference.exec(path)?.[1];
  if (!domain || !skills.has(domain)) return null;
  const root = await realpath(skillRoot);
  const target = join(root, path);
  try {
    if ((await realpath(target)) !== target) return null;
    const content = await readFile(target, 'utf8');
    return Buffer.byteLength(content) <= 48 * 1024 ? content : null;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return null;
    throw new Error('Office skill unavailable');
  }
}
