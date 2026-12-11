import { createHash, randomUUID } from 'node:crypto';
import { artifactManifestSchema } from '@deepauto/contracts';
import {
  type AttachmentConfiguration,
  attachmentObjectContext,
  claimArtifactTransfer,
  createArtifactTransferSession,
  finalizeArtifactTransfer,
  type PrismaClient,
  PrivateArtifactStorage,
  registerTaskArtifact,
  unsafeAttachmentText,
} from '@deepauto/db';
import {
  type GitHubActionsOidcTokenVerifier,
  type GitHubActionsOidcTrustPolicy,
  type GitHubWorkflowController,
  verifyGitHubActionsOidcToken,
} from '@deepauto/github';
import type { Hono } from 'hono';
import { z } from 'zod';

export type ArtifactGatewayConfiguration = AttachmentConfiguration & {
  storageRoot: string;
  oidcTrustPolicy: GitHubActionsOidcTrustPolicy;
  controller: GitHubWorkflowController;
  verifyOidcToken?: GitHubActionsOidcTokenVerifier;
};
async function readBounded(request: Request, maximum: number) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Missing artifact body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, 30_000);
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > maximum) throw new Error('Artifact too large');
      chunks.push(item.value);
    }
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => undefined);
  }
  if (timedOut) throw new Error('Artifact upload timed out');
  return Buffer.concat(chunks);
}
export function mountArtifactRoutes(
  app: Hono,
  prisma: PrismaClient,
  config: ArtifactGatewayConfiguration,
) {
  const storage = new PrivateArtifactStorage(config.storageRoot, config.cipher);
  app.post('/github/actions/artifacts/:executionId/session', async (c) => {
    if (!config.enabled) return c.notFound();
    try {
      const header = c.req.header('authorization') ?? '';
      const token = /^Bearer (.+)$/i.exec(header)?.[1];
      if (!token) return c.json({ error: 'Artifact unavailable' }, 403);
      const executionId = c.req.param('executionId');
      const row = await prisma.execution.findUnique({
        where: { id: executionId },
        select: { capabilityId: true },
      });
      if (
        !row ||
        !['repository.analyze.v1', 'repository.change-pr.v1'].includes(
          row.capabilityId ?? '',
        )
      )
        return c.json({ error: 'Artifact unavailable' }, 403);
      const analysis = row.capabilityId === 'repository.analyze.v1';
      const policy = {
        ...config.oidcTrustPolicy,
        workflowRef: `${config.oidcTrustPolicy.repository}/.github/workflows/${analysis ? 'deepauto-analyze.yml' : 'deepauto-execute.yml'}@refs/heads/main`,
      };
      const claims = await verifyGitHubActionsOidcToken(
        token,
        policy,
        config.verifyOidcToken,
      );
      const runId = Number(claims.run_id);
      if (!Number.isSafeInteger(runId) || runId < 1)
        return c.json({ error: 'Artifact unavailable' }, 403);
      const run = await config.controller.getRun({
        repository: policy.repository,
        runId,
      });
      if (
        run.id !== runId ||
        run.displayTitle !==
          `DeepAuto ${analysis ? 'analysis' : 'execution'} ${executionId}` ||
        !['queued', 'in_progress'].includes(run.status)
      )
        return c.json({ error: 'Artifact unavailable' }, 403);
      const body = z
        .strictObject({
          manifest: artifactManifestSchema,
          slot: z.number().int().min(1).max(3),
        })
        .parse(
          JSON.parse((await readBounded(c.req.raw, 2000)).toString('utf8')),
        );
      const session = await createArtifactTransferSession(
        prisma,
        config,
        {
          executionId,
          runId: BigInt(claims.run_id),
          runAttempt: claims.run_attempt,
        },
        body.manifest,
        body.slot,
      );
      return session
        ? c.json({
            accessToken: session.accessToken,
            expiresAt: session.expiresAt.toISOString(),
            uploadPath: `/github/actions/artifacts/uploads/${session.id}`,
          })
        : c.json({ error: 'Artifact unavailable' }, 409);
    } catch {
      return c.json({ error: 'Artifact unavailable' }, 403);
    }
  });
  app.post('/github/actions/artifacts/uploads/:sessionId', async (c) => {
    if (!config.enabled) return c.notFound();
    const token =
      /^Bearer (.+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
    const session = await claimArtifactTransfer(
      prisma,
      config,
      c.req.param('sessionId'),
      token,
    );
    if (!session) return c.json({ error: 'Artifact unavailable' }, 403);
    let objectKey: string | undefined;
    let artifactId: string | undefined;
    try {
      const bytes = await readBounded(c.req.raw, session.manifest.size);
      if (
        bytes.length !== session.manifest.size ||
        createHash('sha256').update(bytes).digest('hex') !==
          session.manifest.sha256
      )
        throw new Error('Artifact integrity rejected');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0') || unsafeAttachmentText(text))
        throw new Error('Artifact content rejected');
      const id = randomUUID();
      objectKey = randomUUID();
      const registered = await registerTaskArtifact(prisma, config, {
        id,
        messageId: session.messageId,
        objectKey,
        manifest: session.manifest,
        producerKey: `runner-artifact:${session.executionId}:${session.slot}`,
        attemptId: session.attemptId,
        staging: true,
        jobId: (
          await prisma.jobAttempt.findUniqueOrThrow({
            where: { id: session.attemptId },
            select: { jobId: true },
          })
        ).jobId,
      });
      if (!registered?.created) throw new Error('Artifact unavailable');
      artifactId = registered.artifact.id;
      await storage.put(
        bytes,
        attachmentObjectContext(registered.artifact, 'artifact'),
        objectKey,
      );
      if (
        !(await finalizeArtifactTransfer(
          prisma,
          config,
          session.id,
          artifactId,
        ))
      )
        throw new Error('Artifact execution no longer active');
      objectKey = undefined;
      return c.json({ publicId: registered.artifact.publicId }, 201);
    } catch {
      if (objectKey) await storage.remove(objectKey).catch(() => undefined);
      if (artifactId)
        await prisma.taskArtifact.updateMany({
          where: {
            id: artifactId,
            workspaceId: config.workspaceId,
            state: 'STAGING',
          },
          data: { state: 'UNKNOWN', held: true },
        });
      await prisma.artifactTransferSession.updateMany({
        where: {
          id: session.id,
          workspaceId: config.workspaceId,
          state: 'CLAIMED',
        },
        data: { state: 'UNKNOWN' },
      });
      return c.json({ error: 'Artifact unavailable' }, 409);
    }
  });
}
