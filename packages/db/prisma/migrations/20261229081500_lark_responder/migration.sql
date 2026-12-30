-- 不回填历史消息，升级或重投不能把旧对话变成新的云端请求。
CREATE TYPE "CodexQuestionEffort" AS ENUM ('low', 'medium', 'high');
ALTER TABLE "LarkMessage"
    ADD COLUMN "responderBinding" TEXT,
    ADD COLUMN "codexEffort" "CodexQuestionEffort",
    ADD CONSTRAINT "LarkMessage_responder_binding_check" CHECK (
        "responderBinding" IS NULL OR (
            "responderBinding" ~ '^[a-f0-9]{64}$' AND "kind" IN ('CHAT', 'CONVERSATION')
            AND "codexCardDelivery" = 'SKIPPED' AND "acceptingSupplements" IS NULL
        )
    ),
    ADD CONSTRAINT "LarkMessage_codex_effort_check" CHECK (
        "codexEffort" IS NULL OR "kind" = 'CODEX_FEISHU_QA'
    );
