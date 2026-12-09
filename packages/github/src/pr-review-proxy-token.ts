import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

const issuer = 'deepauto-gateway';
const audience = 'deepauto-pr-review-proxy';
const claimsSchema = z.object({
  review_execution_id: z.string().trim().min(1),
  run_id: z.string().regex(/^[1-9]\d*$/),
  run_attempt: z.number().int().positive(),
});

export async function issuePrReviewProxyToken(input: {
  executionId: string;
  runId: bigint;
  runAttempt: number;
  secret: string;
  expiresAt: Date;
  now?: Date;
}): Promise<string> {
  const claims = claimsSchema.parse({
    review_execution_id: input.executionId,
    run_id: String(input.runId),
    run_attempt: input.runAttempt,
  });
  const secret = z.string().min(32).parse(input.secret);
  const now = input.now ?? new Date();
  if (input.expiresAt <= now)
    throw new Error('Review proxy expiry must be in the future');
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(input.executionId)
    .setIssuedAt(Math.floor(now.getTime() / 1000))
    .setExpirationTime(Math.floor(input.expiresAt.getTime() / 1000))
    .sign(new TextEncoder().encode(secret));
}

export async function verifyPrReviewProxyToken(
  token: string,
  secret: string,
  now?: Date,
) {
  const { payload } = await jwtVerify(
    z.string().min(1).parse(token),
    new TextEncoder().encode(z.string().min(32).parse(secret)),
    { issuer, audience, currentDate: now },
  );
  const claims = claimsSchema.parse(payload);
  if (payload.sub !== claims.review_execution_id)
    throw new Error('Review proxy subject mismatch');
  return claims;
}
