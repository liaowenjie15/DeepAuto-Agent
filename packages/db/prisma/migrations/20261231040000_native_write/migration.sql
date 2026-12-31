-- 旧策略和运行保持只读。重开开关时也不能重用已撤销的授权代次。
ALTER TABLE "LarkOfficePolicy"
  ADD COLUMN "nativeVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "nativeRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "nativeGrants" JSONB NOT NULL DEFAULT '[]',
  ADD CONSTRAINT "LarkOfficePolicy_native_scope" CHECK (
    "nativeVersion" IN (1, 2) AND "nativeRevision" >= 0 AND jsonb_typeof("nativeGrants") = 'array'
    AND (("nativeVersion" = 2 AND "nativeEnabled") OR "nativeGrants" = '[]')
  );
ALTER TABLE "LarkNativeRun"
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "grants" JSONB NOT NULL DEFAULT '[]',
  ADD CONSTRAINT "LarkNativeRun_native_scope" CHECK (
    "version" IN (1, 2) AND "revision" >= 0 AND jsonb_typeof("grants") = 'array'
    AND ("version" = 2 OR ("grants" = '[]' AND "revision" = 0))
  );

-- RETURNED 只代表受信进程得到正常返回。不可由此推断业务对象已按要求写入。
ALTER TYPE "LarkToolOperationState" ADD VALUE 'RETURNED';
ALTER TABLE "LarkToolOperation"
  ADD COLUMN "nativeAttemptId" TEXT REFERENCES "JobAttempt"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD COLUMN "nativeStep" INTEGER,
  ADD COLUMN "nativeResourceHash" TEXT,
  ADD COLUMN "nativeRisk" TEXT,
  ADD COLUMN "nativeItems" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "nativeIssuedAt" TIMESTAMP(3),
  ADD COLUMN "nativeElapsedMs" INTEGER,
  ADD CONSTRAINT "LarkToolOperation_native_scope" CHECK (
    ("nativeStep" IS NULL AND "nativeAttemptId" IS NULL AND "nativeResourceHash" IS NULL AND
     "nativeRisk" IS NULL AND cardinality("nativeItems") = 0 AND "nativeIssuedAt" IS NULL AND
     "nativeElapsedMs" IS NULL AND "state"::text <> 'RETURNED') OR
    ("nativeStep" IS NOT NULL AND "nativeStep" > 0 AND "nativeAttemptId" IS NOT NULL AND
     "nativeResourceHash" IS NOT NULL AND "nativeResourceHash" ~ '^[0-9a-f]{64}$' AND
     "action" LIKE 'native.v2:%' AND "targetHash" ~ '^[0-9a-f]{64}$' AND "payloadHash" ~ '^[0-9a-f]{64}$' AND
     "nativeRisk" IS NOT NULL AND "nativeRisk" IN ('write', 'high-risk-write') AND
     cardinality("nativeItems") BETWEEN 1 AND 200 AND "providerResultEncrypted" IS NULL AND
     ("nativeElapsedMs" IS NULL OR ("nativeElapsedMs" >= 0 AND "nativeIssuedAt" IS NOT NULL)) AND
     (("state"::text = 'CLAIMED' AND "finishedAt" IS NULL) OR
      ("finishedAt" IS NOT NULL AND (
       ("state"::text IN ('RETURNED','UNKNOWN') AND "nativeIssuedAt" IS NOT NULL) OR
       ("state"::text = 'REJECTED' AND "nativeIssuedAt" IS NULL)))))
  );
CREATE UNIQUE INDEX "LarkToolOperation_invocationId_nativeStep_key"
  ON "LarkToolOperation"("invocationId", "nativeStep");
ALTER TABLE "LarkWriteConfirmation"
  ADD COLUMN "nativeOperationId" TEXT REFERENCES "LarkToolOperation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD COLUMN "nativeCardId" TEXT,
  ADD CONSTRAINT "LarkWriteConfirmation_native_binding" CHECK (
    ("nativeOperationId" IS NULL AND "nativeCardId" IS NULL) OR
    ("nativeOperationId" IS NOT NULL AND "nativeCardId" IS NOT NULL AND "officeOperationId" IS NULL AND
     "action" LIKE 'native.v2:%' AND "officeCodeHash" IS NULL AND "officePreviousCodeHash" IS NULL AND
     "officeOutcome" IS NULL AND ("consumedAt" IS NULL OR "invalidatedAt" IS NULL))
  );
CREATE UNIQUE INDEX "LarkWriteConfirmation_nativeOperationId_key"
  ON "LarkWriteConfirmation"("nativeOperationId");
