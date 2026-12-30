import { codexFeishuGenerationSchema } from '@deepauto/contracts';
import { jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';

const issuer = 'deepauto-gateway';
const audience = 'deepauto-codex-proxy';

const boundRunSchema = z.object({
  runId: z.string().regex(/^[1-9]\d*$/),
  runAttempt: z.number().int().positive(),
});

const officeRunSchema = boundRunSchema.extend({
  attemptId: z.string().min(1).max(128),
});

// 旧问答凭证没有生成轮次。新版必须同时绑定 Attempt 和生成轮次。
const feishuRunSchema = z.union([
  boundRunSchema.strict(),
  officeRunSchema
    .extend({
      generation: codexFeishuGenerationSchema,
      agent: z.literal(true).optional(),
    })
    .strict(),
]);

const issueInputSchema = z.object({
  executionId: z.string().trim().min(1),
  expiresAt: z.date(),
  secret: z.string().min(32),
  now: z.date().optional(),
  smokeRun: boundRunSchema.optional(),
  feishuRun: feishuRunSchema.optional(),
  officeRun: officeRunSchema.optional(),
  codeRun: officeRunSchema.optional(),
});

const claimsSchema = z.object({
  execution_id: z.string().trim().min(1),
  smoke_run: boundRunSchema.optional(),
  feishu_run: feishuRunSchema.optional(),
  office_run: officeRunSchema.optional(),
  code_run: officeRunSchema.optional(),
});

export type ExecutionProxyTokenClaims = z.infer<typeof claimsSchema>;

function signingKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

export async function issueExecutionProxyToken(input: {
  executionId: string;
  expiresAt: Date;
  secret: string;
  now?: Date;
  smokeRun?: z.input<typeof boundRunSchema>;
  feishuRun?: z.input<typeof feishuRunSchema>;
  officeRun?: z.input<typeof officeRunSchema>;
  codeRun?: z.input<typeof officeRunSchema>;
}): Promise<string> {
  const parsed = issueInputSchema.parse(input);
  if (
    [
      parsed.smokeRun,
      parsed.feishuRun,
      parsed.officeRun,
      parsed.codeRun,
    ].filter(Boolean).length > 1
  )
    throw new Error('Execution proxy token has multiple workflow bindings');
  const now = parsed.now ?? new Date();
  if (parsed.expiresAt <= now) {
    throw new Error('Execution proxy token expiry must be in the future');
  }

  return new SignJWT({
    execution_id: parsed.executionId,
    ...(parsed.smokeRun ? { smoke_run: parsed.smokeRun } : {}),
    ...(parsed.feishuRun ? { feishu_run: parsed.feishuRun } : {}),
    ...(parsed.officeRun ? { office_run: parsed.officeRun } : {}),
    ...(parsed.codeRun ? { code_run: parsed.codeRun } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(parsed.executionId)
    .setIssuedAt(Math.floor(now.getTime() / 1000))
    .setExpirationTime(Math.floor(parsed.expiresAt.getTime() / 1000))
    .sign(signingKey(parsed.secret));
}

export async function verifyExecutionProxyToken(
  token: string,
  secret: string,
  now?: Date,
): Promise<ExecutionProxyTokenClaims> {
  const parsedToken = z.string().trim().min(1).parse(token);
  const parsedSecret = z.string().min(32).parse(secret);
  const { payload } = await jwtVerify(parsedToken, signingKey(parsedSecret), {
    issuer,
    audience,
    currentDate: now,
  });
  const claims = claimsSchema.parse(payload);
  if (
    payload.sub !== claims.execution_id ||
    [
      claims.smoke_run,
      claims.feishu_run,
      claims.office_run,
      claims.code_run,
    ].filter(Boolean).length > 1
  ) {
    throw new Error('Execution proxy token subject does not match execution');
  }
  return claims;
}
