import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 只从可信工作流版本复制本脚本。已有 PR 的目标完全取自 OIDC 引导响应。
const [mode, state] = process.argv.slice(2);
const repository = process.env.GITHUB_REPOSITORY;
const repositoryId = process.env.GITHUB_REPOSITORY_ID;
const base = process.env.GITHUB_REF_NAME;
const file = join(state, 'authorized-target.json');
const bootstrap =
  mode === 'prepare'
    ? JSON.parse(readFileSync(join(state, 'bootstrap.json'), 'utf8'))
    : null;
const target =
  mode === 'prepare'
    ? bootstrap.pullRequestTarget
    : JSON.parse(readFileSync(file, 'utf8'));
const fail = () => {
  throw new Error('Authorized pull request target is unavailable');
};
const git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
async function read(path) {
  const response = await fetch(
    'https://api.github.com/repos/' + repository + path,
    {
      headers: {
        Authorization: 'Bearer ' + process.env.GH_TOKEN,
        Accept: 'application/vnd.github+json',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok) fail();
  return response.json();
}

if (
  mode === 'prepare' &&
  target &&
  !bootstrap.commentDelivery &&
  bootstrap.codeSupplementVersion !== 1
)
  fail();
if (
  mode === 'prepare' &&
  bootstrap.commentDelivery &&
  bootstrap.codeSupplementVersion
)
  fail();
if (mode === 'authorize') {
  const authorization = JSON.parse(
    readFileSync(join(state, 'comment-delivery.json'), 'utf8'),
  );
  if (
    !process.env.GH_TOKEN ||
    !repositoryId ||
    !repository ||
    base !== 'main' ||
    authorization.baseSha !== process.env.GITHUB_SHA ||
    authorization.repositoryId !== repositoryId ||
    authorization.number !== (target?.number ?? null) ||
    authorization.headRef !== (target?.headRef ?? null) ||
    authorization.headSha !== (target?.headSha ?? null)
  )
    fail();
  // 本地 checkout 的基准不会随远端更新。创建新 PR 前再读取仓库和默认分支。
  if (!target) {
    const [repoInfo, currentBase] = await Promise.all([
      read(''),
      read('/branches/main'),
    ]);
    if (
      String(repoInfo.id) !== repositoryId ||
      repoInfo.full_name !== repository ||
      repoInfo.default_branch !== base ||
      repoInfo.archived !== false ||
      repoInfo.disabled !== false ||
      currentBase.name !== base ||
      currentBase.commit.sha !== authorization.baseSha
    )
      fail();
  }
  const parents = git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
  if (
    parents.length !== 2 ||
    parents[1] !== (target ? target.headSha : authorization.baseSha)
  )
    fail();
} else if (mode === 'prepare' && target === undefined) {
  writeFileSync(file, 'null', { flag: 'wx', mode: 0o600 });
} else {
  if (
    !target ||
    !['prepare', 'deliver'].includes(mode) ||
    base !== 'main' ||
    !process.env.GH_TOKEN ||
    !repositoryId ||
    target.repositoryId !== repositoryId ||
    !Number.isSafeInteger(target.number) ||
    target.number < 1 ||
    !/^[a-f0-9]{40}$/.test(target.headSha) ||
    typeof target.headRef !== 'string' ||
    target.headRef === base ||
    target.headRef.startsWith('-') ||
    !/^[\p{L}\p{N}_./-]+$/u.test(target.headRef)
  )
    fail();
  const ref = 'refs/heads/' + target.headRef;
  git('check-ref-format', ref);
  const [pr, branch] = await Promise.all([
    read('/pulls/' + target.number),
    read('/branches/' + encodeURIComponent(target.headRef)),
  ]);
  if (
    pr.number !== target.number ||
    pr.merged !== false ||
    pr.state !== 'open' ||
    String(pr.base.repo.id) !== repositoryId ||
    String(pr.head.repo.id) !== repositoryId ||
    pr.head.repo.full_name !== repository ||
    pr.base.repo.full_name !== repository ||
    pr.base.repo.default_branch !== base ||
    pr.base.ref !== base ||
    pr.base.sha !== process.env.GITHUB_SHA ||
    pr.head.ref !== target.headRef ||
    pr.head.sha !== target.headSha ||
    branch.name !== target.headRef ||
    branch.commit.sha !== target.headSha ||
    branch.protected !== false
  )
    fail();
  if (mode === 'prepare') {
    const helper =
      '!f() { echo username=x-access-token; echo password="$GH_TOKEN"; }; f';
    git(
      '-c',
      'credential.helper=' + helper,
      'fetch',
      '--no-tags',
      '--depth=1',
      'origin',
      ref + ':refs/remotes/origin/approved-head',
    );
    if (git('rev-parse', 'origin/approved-head') !== target.headSha) fail();
    writeFileSync(file, JSON.stringify(target), { flag: 'wx', mode: 0o600 });
  } else {
    if (git('rev-parse', 'HEAD^') !== target.headSha) fail();
    const helper =
      '!f() { echo username=x-access-token; echo password="$GH_TOKEN"; }; f';
    git(
      '-c',
      'credential.helper=' + helper,
      'push',
      '--force-with-lease=' + ref + ':' + target.headSha,
      'https://github.com/' + repository + '.git',
      'HEAD:' + ref,
    );
    process.stdout.write(
      'https://github.com/' + repository + '/pull/' + target.number,
    );
  }
}
