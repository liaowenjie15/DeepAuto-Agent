import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, cp, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const larkArchiveHash =
  '4a12dcb7a0aab25986d8bcd046cb45b08278531a9aac3a12b53cf3d94738fe80';
const skillName = /^lark-[a-z][a-z-]+$/;

export function runQuiet(executable, args, cwd, env, timeout = 60_000) {
  const result = spawnSync(executable, args, {
    cwd,
    env,
    stdio: 'ignore',
    timeout,
    killSignal: 'SIGKILL',
  });
  if (result.status !== 0) throw new Error();
}

export async function installLark(state, env, installDir, larkVersion) {
  const asset = `lark-cli-${larkVersion}-linux-amd64.tar.gz`;
  const archive = join(installDir, asset);
  runQuiet(
    'curl',
    [
      '--fail',
      '--silent',
      '--location',
      '--max-redirs',
      '3',
      '--proto',
      '=https',
      '--max-time',
      '45',
      '--output',
      archive,
      `https://github.com/larksuite/cli/releases/download/v${larkVersion}/${asset}`,
    ],
    state,
    env,
  );
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== larkArchiveHash) throw new Error();
  runQuiet('tar', ['-xzf', archive, '-C', installDir, 'lark-cli'], state, env);
  await chmod(join(installDir, 'lark-cli'), 0o700);
}
export async function inventory(root, folder = root, files = new Map()) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await inventory(root, path, files);
    else if (entry.isFile()) files.set(relative(root, path), path);
    else throw new Error();
  }
  return files;
}

export async function assembleSkills(source, target, skillCount) {
  const entries = (await readdir(source, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && skillName.test(entry.name),
  );
  if (entries.length !== skillCount) throw new Error();
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const root = join(source, entry.name);
    const files = await inventory(root);
    if (!files.has('SKILL.md')) throw new Error();
    await cp(root, join(target, entry.name), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
  const files = await inventory(target);
  for (const [key, file] of files) {
    if (!key.endsWith('.md')) continue;
    const md = (await readFile(file, 'utf8'))
      .replace(
        /^([ \t]*)(?:```|~~~)[^\n]*\n[\s\S]*?^\1(?:```|~~~)[^\n]*$/gm,
        '',
      )
      .replace(/`+[^`\n]+`+/g, '');
    for (const [, link] of md.matchAll(
      /\]\(<?([^<>\s)]+)>?(?:\s+"[^"]*")?\)/g,
    )) {
      const targetPath = link.split('#', 1)[0];
      if (
        !targetPath ||
        /^[a-z][a-z\d+.-]*:/i.test(targetPath) ||
        targetPath.startsWith('//')
      )
        continue;
      if (!targetPath.includes('/') && !/\.[a-z\d]+$/i.test(targetPath))
        continue;
      const resolved = resolve(dirname(file), decodeURIComponent(targetPath));
      const local = relative(target, resolved);
      if (
        local === '..' ||
        local.startsWith('../') ||
        isAbsolute(local) ||
        !(
          files.has(local) ||
          (await stat(resolved).catch(() => null))?.isDirectory()
        )
      )
        throw new Error();
    }
  }
}
