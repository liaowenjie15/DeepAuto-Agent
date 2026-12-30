-- 无工具问答和只读工具 Agent 共用补充消息状态机。其余执行仍不得持有轮次。
ALTER TABLE "Execution"
    DROP CONSTRAINT "Execution_codex_supplement_phase_check",
    ADD CONSTRAINT "Execution_codex_supplement_phase_check" CHECK (
        "codexSupplementPhase" IS NULL OR (
            "capabilityId" IS NOT NULL
            AND "capabilityId" IN ('codex.feishu-qa.v1', 'codex.feishu-agent.v1')
            AND "bootstrapUsedAt" IS NOT NULL AND "externalRunId" IS NOT NULL
            AND "externalRunAttempt" IS NOT DISTINCT FROM 1
            AND ("status" = 'RUNNING' OR "codexSupplementPhase" = 'CLOSED')
        )
    );
