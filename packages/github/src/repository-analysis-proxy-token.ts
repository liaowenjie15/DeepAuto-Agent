import {
  type RepositoryAnalysisGeneration,
  repositoryAnalysisGenerationSchema,
} from '@deepauto/contracts';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

const schema = z.object({
  analysis_execution_id: z.string().trim().min(1),
  run_id: z.string().regex(/^[1-9]\d*$/),
  run_attempt: z.number().int().positive(),
  generation: repositoryAnalysisGenerationSchema.optional(),
  capability: z.literal('repository.analyze.v1'),
});

export async function issueRepositoryAnalysisProxyToken(input: {
  executionId: string;
  runId: bigint;
  runAttempt: number;
  generation?: RepositoryAnalysisGeneration;
  secret: string;
  expiresAt: Date;
  now?: Date;
}) {
  const claims = schema.parse({
    analysis_execution_id: input.executionId,
    run_id: String(input.runId),
    run_attempt: input.runAttempt,
    generation: input.generation,
    capability: 'repository.analyze.v1',
  });
  const now = input.now ?? new Date();
  if (input.expiresAt <= now)
    throw new Error('Analysis proxy expiry must be in the future');
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('deepauto-gateway')
    .setAudience('deepauto-repository-analysis-proxy')
    .setSubject(input.executionId)
    .setIssuedAt(Math.floor(now.getTime() / 1000))
    .setExpirationTime(Math.floor(input.expiresAt.getTime() / 1000))
    .sign(new TextEncoder().encode(z.string().min(32).parse(input.secret)));
}

export async function verifyRepositoryAnalysisProxyToken(
  token: string,
  secret: string,
  now?: Date,
) {
  const { payload } = await jwtVerify(
    z.string().min(1).parse(token),
    new TextEncoder().encode(z.string().min(32).parse(secret)),
    {
      issuer: 'deepauto-gateway',
      audience: 'deepauto-repository-analysis-proxy',
      currentDate: now,
    },
  );
  const claims = schema.parse(payload);
  if (payload.sub !== claims.analysis_execution_id)
    throw new Error('Analysis proxy subject mismatch');
  return claims;
}
