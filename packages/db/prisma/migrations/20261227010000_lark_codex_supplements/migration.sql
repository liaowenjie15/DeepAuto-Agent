CREATE TYPE "CodexSupplementPhase" AS ENUM ('OPEN', 'FIRST_RUNNING', 'SECOND_READY', 'SECOND_RUNNING', 'CLOSED');

ALTER TABLE "Execution"
    ADD COLUMN "codexSupplementPhase" "CodexSupplementPhase",
    ADD CONSTRAINT "Execution_codex_supplement_phase_check" CHECK (
        "codexSupplementPhase" IS NULL OR (
            "capabilityId" IS NOT DISTINCT FROM 'codex.feishu-qa.v1'
            AND "bootstrapUsedAt" IS NOT NULL AND "externalRunId" IS NOT NULL
            AND "externalRunAttempt" IS NOT DISTINCT FROM 1
            AND ("status" = 'RUNNING' OR "codexSupplementPhase" = 'CLOSED')
        )
    );

ALTER TABLE "LarkMessage"
    ADD COLUMN "supplementExecutionId" TEXT,
    ADD CONSTRAINT "LarkMessage_supplementExecutionId_fkey"
        FOREIGN KEY ("supplementExecutionId") REFERENCES "Execution"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
    ADD CONSTRAINT "LarkMessage_supplement_execution_check" CHECK (
        "supplementExecutionId" IS NULL OR (
            "kind" = 'SUPPLEMENT' AND "supplementTargetId" IS NOT NULL
        )
    );

CREATE INDEX "LarkMessage_codex_supplements_idx" ON "LarkMessage"("supplementExecutionId", "supplementState", "ingressSequence");
