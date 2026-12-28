CREATE TYPE "LarkSupplementExclusionReason" AS ENUM ('ANALYSIS_MODEL_BUDGET');

ALTER TABLE "RepositoryAnalysis"
    ADD COLUMN "supplementPhase" "CodexSupplementPhase",
    ADD CONSTRAINT "RepositoryAnalysis_supplement_phase_check" CHECK (
        "supplementPhase" IS NULL OR (
            ("finishedAt" IS NULL OR "supplementPhase" = 'CLOSED')
            AND ("supplementPhase" IN ('OPEN', 'CLOSED') OR
                 ("startedAt" IS NOT NULL AND "viewEncrypted" IS NOT NULL AND "modelCalls" > 0))
        )
    );

-- 只保留受理时的绑定标识与版本，解绑后不能将历史补充归给新的身份。
ALTER TABLE "LarkMessage"
    ADD COLUMN "supplementBindingId" TEXT,
    ADD COLUMN "supplementBindingVersion" INTEGER,
    ADD COLUMN "supplementExclusionReason" "LarkSupplementExclusionReason",
    ADD CONSTRAINT "LarkMessage_supplement_binding_check" CHECK (
        ("supplementBindingId" IS NULL AND "supplementBindingVersion" IS NULL) OR (
            "supplementExecutionId" IS NOT NULL AND "supplementBindingId" IS NOT NULL
            AND "supplementBindingId" <> '' AND "supplementBindingVersion" IS NOT NULL
            AND "supplementBindingVersion" > 0
        )
    ),
    ADD CONSTRAINT "LarkMessage_supplement_exclusion_check" CHECK (
        "supplementExclusionReason" IS NULL OR (
            "supplementBindingId" IS NOT NULL AND "supplementState" IS NOT DISTINCT FROM 'NOT_INCLUDED'
        )
    );
