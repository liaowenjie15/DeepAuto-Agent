ALTER TYPE "LarkSupplementExclusionReason" ADD VALUE 'CODE_TARGET';
ALTER TYPE "LarkSupplementExclusionReason" ADD VALUE 'CODE_SCOPE';
CREATE TYPE "CodeSupplementPhase" AS ENUM ('OPEN', 'CLOSED');

ALTER TABLE "GitHubAutomationRequest"
    ADD COLUMN "developmentBaseSha" TEXT,
    ADD COLUMN "headRef" TEXT,
    ADD COLUMN "headSha" TEXT,
    ADD CONSTRAINT "GitHubAutomationRequest_development_target_check" CHECK (
        ("developmentBaseSha" IS NULL AND "headRef" IS NULL AND "headSha" IS NULL)
        OR ("developmentBaseSha" IS NOT NULL AND "developmentBaseSha" ~ '^[0-9a-f]{40}$'
            AND "larkMessageId" IS NOT NULL AND (
                ("targetKind" = 'NEW_PULL_REQUEST' AND "pullRequestNumber" IS NULL
                  AND "headRef" IS NULL AND "headSha" IS NULL)
                OR ("targetKind" = 'PULL_REQUEST' AND "pullRequestNumber" IS NOT NULL AND "pullRequestNumber" > 0
                  AND "headRef" IS NOT NULL AND "headRef" NOT IN ('', 'main')
                  AND "headSha" IS NOT NULL AND "headSha" ~ '^[0-9a-f]{40}$')
            ))
    );

-- 只在首次受理时冻结开发目标。禁止把旧排队记录升级成可执行请求。
CREATE FUNCTION prevent_automation_retarget() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW."developmentBaseSha" IS NOT NULL OR OLD."developmentBaseSha" IS NOT NULL)
       AND NEW IS DISTINCT FROM OLD THEN
        RAISE EXCEPTION 'Immutable automation request';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER "GitHubAutomationRequest_immutable"
    BEFORE UPDATE ON "GitHubAutomationRequest" FOR EACH ROW EXECUTE FUNCTION prevent_automation_retarget();

ALTER TABLE "Execution"
    ADD COLUMN "codeSupplementPhase" "CodeSupplementPhase",
    ADD COLUMN "codeSupplementBatch" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "codeModelBatch" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "codeBindingId" TEXT,
    ADD COLUMN "codeBindingVersion" INTEGER,
    ADD COLUMN "codeBaseSha" TEXT,
    ADD COLUMN "codeDeliveryClaimedAt" TIMESTAMP(3),
    ADD CONSTRAINT "Execution_code_binding_check" CHECK (
        ("codeBindingId" IS NULL AND "codeBindingVersion" IS NULL) OR
        ("capabilityId" IS NOT DISTINCT FROM 'repository.change-pr.v1'
          AND "codeBindingId" IS NOT NULL AND "codeBindingId" <> ''
          AND "codeBindingVersion" IS NOT NULL AND "codeBindingVersion" > 0)
    ),
    ADD CONSTRAINT "Execution_code_supplement_phase_check" CHECK (
        ("codeSupplementPhase" IS NULL AND "codeSupplementBatch" = 0 AND "codeModelBatch" = 0
          AND "codeDeliveryClaimedAt" IS NULL AND "codeBaseSha" IS NULL)
        OR ("codeSupplementPhase" IS NOT NULL AND "codeBindingId" IS NOT NULL
          AND "codeBaseSha" IS NOT NULL AND "codeBaseSha" ~ '^[0-9a-f]{40}$'
          AND "bootstrapUsedAt" IS NOT NULL AND "externalRunId" IS NOT NULL
          AND "externalRunAttempt" IS NOT NULL AND "externalRunAttempt" > 0
          AND "codeSupplementBatch" >= "codeModelBatch" AND "codeModelBatch" >= 0
          AND ("status" = 'RUNNING' OR "codeSupplementPhase" = 'CLOSED')
          AND ("codeDeliveryClaimedAt" IS NULL OR ("codeSupplementPhase" = 'CLOSED'
            AND "codeModelBatch" = "codeSupplementBatch")))
    );

ALTER TABLE "LarkMessage"
    ADD COLUMN "supplementBatch" INTEGER,
    ADD CONSTRAINT "LarkMessage_code_batch_check" CHECK (
        "supplementBatch" IS NULL OR ("supplementBatch" > 0 AND "supplementExecutionId" IS NOT NULL
          AND "supplementBindingId" IS NOT NULL AND "supplementState" IN ('PROCESSING', 'CONSUMED', 'UNKNOWN'))
    );
