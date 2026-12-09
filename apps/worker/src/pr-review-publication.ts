import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSafeExecutionSummary } from '@deepauto/contracts';
import {
  type ClaimedPrReviewPublication,
  claimNextPrReviewPublication,
  confirmUncertainPrReviewPublication,
  createReviewForUpdatedPr,
  findUncertainPrReviewPublications,
  finishPrReviewPublication,
  isPrReviewPublicationAuthorized,
  markUnconfirmedPrReviewPublicationUnknown,
  type PrismaClient,
} from '@deepauto/db';
import {
  createGitHubInstallationAccessToken,
  findPublishedGitHubPullRequestReview,
  type GitHubAppCredentials,
  type GitHubCommitCi,
  type GitHubPullRequestDiff,
  getGitHubPullRequestReviewTarget,
  publishGitHubPullRequestReview,
  readGitHubCommitCi,
  readGitHubPullRequestDiff,
} from '@deepauto/github';

type PublicationConfiguration = {
  repository: string;
  repositoryId: string;
  botUserId: string;
  credentials: GitHubAppCredentials;
};

async function git(
  directory: string,
  args: string[],
  accessToken?: string,
): Promise<void> {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(accessToken
      ? {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${accessToken}`).toString('base64')}`,
        }
      : {}),
  };
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', args, { cwd: directory, env, stdio: 'ignore' });
    child.once('error', () =>
      reject(new Error('Git checkout could not start')),
    );
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('Git checkout failed')),
    );
  });
}

async function fixedCheckout(
  repository: string,
  pullRequestNumber: number,
  baseSha: string,
  headSha: string,
  accessToken: string,
) {
  const directory = await mkdtemp(join(tmpdir(), 'deepauto-review-publish-'));
  try {
    await git(directory, ['init', '-q']);
    await git(directory, [
      'remote',
      'add',
      'origin',
      `https://github.com/${repository}.git`,
    ]);
    await git(
      directory,
      [
        'fetch',
        '--no-tags',
        'origin',
        baseSha,
        headSha,
        `refs/pull/${pullRequestNumber}/head`,
      ],
      accessToken,
    );
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export function renderReview(
  claim: ClaimedPrReviewPublication,
  diff: GitHubPullRequestDiff,
  ci: GitHubCommitCi,
) {
  const files = new Map(diff.files.map((file) => [file.path, file]));
  const comments: Array<{
    path: string;
    line: number;
    startLine?: number;
    body: string;
  }> = [];
  const fallback: string[] = [];
  for (const finding of claim.result.findings) {
    const file = files.get(finding.path);
    const locationValid =
      file?.kind === 'text' &&
      finding.line !== undefined &&
      file.rightLineRanges.some(
        (range) =>
          finding.line! >= range.start &&
          finding.line! <= range.end &&
          (finding.startLine === undefined ||
            (finding.startLine >= range.start &&
              finding.startLine <= finding.line!)),
      );
    const body = `[${finding.severity} / ${finding.category}] ${finding.body}${finding.suggestion ? `\n\n建议：${finding.suggestion}` : ''}`;
    if (locationValid && finding.line !== undefined)
      comments.push({
        path: finding.path,
        line: finding.line,
        ...(finding.startLine === undefined
          ? {}
          : { startLine: finding.startLine }),
        body,
      });
    else
      fallback.push(
        `- ${finding.path}${finding.line ? `:${finding.line}` : ''}：${body.replace(/\n/g, ' ')}（行内位置无法确认，已改为总评）`,
      );
  }
  const unreviewed = claim.result.coverage.filter(
    (item) => item.status === 'not_reviewed',
  );
  const lines = [
    claim.marker,
    '## DeepAuto PR 审查',
    `审查状态：${claim.result.status === 'completed' ? '已完成' : '未完成'}。固定 base ${claim.baseSha}，head ${claim.headSha}。`,
    `文本文件覆盖：${claim.result.coverage.length - unreviewed.length}/${claim.result.coverage.length}。`,
    ...(claim.result.statusReason
      ? [`未完成原因：${claim.result.statusReason}`]
      : []),
    '',
    '### AI 发现与测试建议',
    `发现 ${claim.result.findings.length} 项；测试缺口 ${claim.result.testGaps.length} 项。`,
    ...fallback,
    ...claim.result.testGaps.map((gap) => `- ${gap.path}：${gap.behavior}`),
    ...(unreviewed.length
      ? [
          '',
          '### 未审查内容',
          ...unreviewed.map((item) => `- ${item.path}：${item.reason}`),
        ]
      : []),
    '',
    '### 本地检查',
    ...claim.result.checks
      .filter((check) => check.source === 'agent')
      .map(
        (check) =>
          `- ${check.name}：${check.status}${check.reason ? `（${check.reason}）` : ''}`,
      ),
    '',
    '### 独立 CI',
    `- 提交 ${claim.headSha}：${ci.status}。${ci.details}`,
    '',
    'AI 审查意见、本地检查和独立 CI 是三种不同来源；此 Review 不代表合并批准。',
  ];
  const body = lines.join('\n');
  if (
    !isSafeExecutionSummary(body) ||
    comments.some((item) => !isSafeExecutionSummary(item.body))
  ) {
    throw new Error('Review publication content is unsafe');
  }
  return { body, comments };
}

export async function publishNextPrReview(
  prisma: PrismaClient,
  config: PublicationConfiguration,
): Promise<void> {
  const claim = await claimNextPrReviewPublication(prisma, {
    id: config.repositoryId,
    fullName: config.repository,
  });
  if (!claim) return;
  let checkout: string | undefined;
  try {
    const readToken = (
      await createGitHubInstallationAccessToken(
        config.credentials,
        config.repository,
        {},
        { contents: 'read', pull_requests: 'read' },
      )
    ).token;
    const target = await getGitHubPullRequestReviewTarget(readToken, {
      repository: claim.repositoryFullName,
      pullRequestNumber: claim.pullRequestNumber,
    });
    if (
      target.baseRepositoryId !== claim.providerRepositoryId ||
      target.headRepositoryId === null
    ) {
      await finishPrReviewPublication(prisma, claim, {
        status: 'FAILED',
        reason: 'PR repository identity is unavailable or changed',
      });
      return;
    }
    if (target.baseSha !== claim.baseSha || target.headSha !== claim.headSha) {
      await createReviewForUpdatedPr(prisma, claim, target);
      await finishPrReviewPublication(prisma, claim, {
        status: 'STALE',
        reason: 'PR base or head changed before publication',
      });
      return;
    }
    checkout = await fixedCheckout(
      claim.repositoryFullName,
      claim.pullRequestNumber,
      claim.baseSha,
      claim.headSha,
      readToken,
    );
    const diff = await readGitHubPullRequestDiff({
      checkoutDir: checkout,
      baseSha: claim.baseSha,
      headSha: claim.headSha,
    });
    if (diff.diffSha256 !== claim.result.subject.diffSha256) {
      await finishPrReviewPublication(prisma, claim, {
        status: 'FAILED',
        reason: 'Fixed PR diff does not match reviewed content',
      });
      return;
    }
    let ci: GitHubCommitCi = {
      status: 'unknown',
      details: 'Independent CI could not be read for this commit',
    };
    try {
      const actionsToken = (
        await createGitHubInstallationAccessToken(
          config.credentials,
          config.repository,
          {},
          { actions: 'read' },
        )
      ).token;
      ci = await readGitHubCommitCi(actionsToken, {
        repository: claim.repositoryFullName,
        pullRequestNumber: claim.pullRequestNumber,
        baseSha: claim.baseSha,
        headSha: claim.headSha,
      });
    } catch {
      /* CI is independent of the review publication. */
    }
    const { body, comments } = renderReview(claim, diff, ci);
    const existing = await findPublishedGitHubPullRequestReview(readToken, {
      repository: claim.repositoryFullName,
      pullRequestNumber: claim.pullRequestNumber,
      marker: claim.marker,
      headSha: claim.headSha,
      botUserId: config.botUserId,
    });
    if (existing) {
      await finishPrReviewPublication(prisma, claim, {
        status: 'PUBLISHED',
        reviewId: existing,
      });
      return;
    }
    if (!(await isPrReviewPublicationAuthorized(prisma, claim))) {
      await finishPrReviewPublication(prisma, claim, {
        status: 'FAILED',
        reason: 'Review publication authorization changed before write',
      });
      return;
    }
    const writeToken = (
      await createGitHubInstallationAccessToken(
        config.credentials,
        config.repository,
        {},
        { pull_requests: 'write' },
      )
    ).token;
    const reviewId = await publishGitHubPullRequestReview(writeToken, {
      repository: claim.repositoryFullName,
      pullRequestNumber: claim.pullRequestNumber,
      expectedBaseRepositoryId: claim.providerRepositoryId,
      expectedBaseSha: claim.baseSha,
      expectedHeadSha: claim.headSha,
      expectedDiffSha256: diff.diffSha256,
      checkoutDir: checkout,
      body,
      event: claim.result.findings.some(
        (finding) => finding.severity === 'blocking',
      )
        ? 'REQUEST_CHANGES'
        : 'COMMENT',
      comments,
    });
    await finishPrReviewPublication(prisma, claim, {
      status: 'PUBLISHED',
      reviewId,
    });
  } catch {
    // A POST can reach GitHub even if its response is lost. Reconcile by marker, never repeat POST.
    await finishPrReviewPublication(prisma, claim, {
      status: 'UNKNOWN',
      reason: 'Review publication outcome requires read-only reconciliation',
    });
    try {
      const token = (
        await createGitHubInstallationAccessToken(
          config.credentials,
          config.repository,
          {},
          { pull_requests: 'read' },
        )
      ).token;
      const latest = await getGitHubPullRequestReviewTarget(token, {
        repository: claim.repositoryFullName,
        pullRequestNumber: claim.pullRequestNumber,
      });
      if (
        latest.baseRepositoryId === claim.providerRepositoryId &&
        latest.headRepositoryId !== null &&
        (latest.baseSha !== claim.baseSha || latest.headSha !== claim.headSha)
      ) {
        await createReviewForUpdatedPr(prisma, claim, latest);
      }
    } catch {
      /* A later webhook or reconciliation can observe the changed PR. */
    }
  } finally {
    if (checkout) await rm(checkout, { recursive: true, force: true });
  }
}

export async function reconcilePrReviewPublications(
  prisma: PrismaClient,
  config: PublicationConfiguration,
): Promise<void> {
  const uncertain = await findUncertainPrReviewPublications(
    prisma,
    config.repositoryId,
  );
  for (const item of uncertain) {
    if (
      item.providerRepositoryId !== config.repositoryId ||
      item.repositoryFullName !== config.repository ||
      !item.member.active ||
      !item.repository.enabled ||
      !item.providerActorId ||
      item.member.githubUserId !== item.providerActorId ||
      !item.publicationMarker
    )
      continue;
    try {
      const token = (
        await createGitHubInstallationAccessToken(
          config.credentials,
          config.repository,
          {},
          { pull_requests: 'read' },
        )
      ).token;
      const reviewId = await findPublishedGitHubPullRequestReview(token, {
        repository: item.repositoryFullName,
        pullRequestNumber: item.pullRequestNumber,
        marker: item.publicationMarker,
        headSha: item.headSha,
        botUserId: config.botUserId,
      });
      if (reviewId) {
        await confirmUncertainPrReviewPublication(prisma, {
          id: item.id,
          workspaceId: item.workspaceId,
          actorId: item.actorId,
          providerRepositoryId: item.providerRepositoryId,
          marker: item.publicationMarker,
          reviewId,
        });
      } else {
        if (item.publicationClaimedAt)
          await markUnconfirmedPrReviewPublicationUnknown(prisma, {
            id: item.id,
            workspaceId: item.workspaceId,
            actorId: item.actorId,
            providerRepositoryId: item.providerRepositoryId,
            marker: item.publicationMarker,
            claimedAt: item.publicationClaimedAt,
          });
        const latest = await getGitHubPullRequestReviewTarget(token, {
          repository: item.repositoryFullName,
          pullRequestNumber: item.pullRequestNumber,
        });
        if (
          latest.baseRepositoryId === item.providerRepositoryId &&
          latest.headRepositoryId !== null &&
          (latest.baseSha !== item.baseSha || latest.headSha !== item.headSha)
        ) {
          await createReviewForUpdatedPr(
            prisma,
            { ...item, providerActorId: item.providerActorId },
            latest,
          );
        }
      }
    } catch {
      /* Read-only reconciliation may run again. */
    }
  }
}
