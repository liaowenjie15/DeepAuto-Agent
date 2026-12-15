ALTER TYPE "LarkMessageKind" ADD VALUE 'CODEX_FEISHU_QA';

CREATE TYPE "LarkCodexCardStage" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'TIMED_OUT');

ALTER TABLE "LarkMessage"
    ADD COLUMN "codexCardDelivery" "LarkDeliveryState" NOT NULL DEFAULT 'SKIPPED',
    ADD COLUMN "codexCardStage" "LarkCodexCardStage",
    ADD COLUMN "codexCardMessageId" TEXT,
    ADD COLUMN "codexCardClaimedAt" TIMESTAMP(3);

CREATE INDEX "LarkMessage_codex_card_delivery_idx"
    ON "LarkMessage"("appId", "tenantKey", "kind", "codexCardDelivery", "createdAt");
