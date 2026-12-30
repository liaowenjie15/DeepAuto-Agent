-- 历史授权没有保留完整实授范围。升级绝不为旧连接、消息或作业补权。
ALTER TABLE "LarkOfficePolicy" ADD COLUMN "nativeEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "LarkUserConnection" ADD COLUMN "nativeReadVerified" BOOLEAN NOT NULL DEFAULT false,
    ADD CONSTRAINT "LarkUserConnection_native_read_check" CHECK (
        NOT "nativeReadVerified" OR ("officeRead" AND "grantSequence" > 0)
    );

CREATE TABLE "LarkNativeRun" (
    "messageId" TEXT PRIMARY KEY REFERENCES "LarkMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "workflowSha" TEXT CHECK ("workflowSha" ~ '^[a-f0-9]{40}$'),
    "grant" BIGINT,
    "privateOnly" BOOLEAN NOT NULL DEFAULT false,
    "userRead" BOOLEAN NOT NULL DEFAULT false,
    "deadlineAt" TIMESTAMP(3) NOT NULL,
    "stepsLeft" INTEGER NOT NULL,
    "inputLeft" INTEGER NOT NULL,
    "outputLeft" INTEGER NOT NULL,
    CONSTRAINT "LarkNativeRun_limits" CHECK (
        "stepsLeft" >= 0 AND "inputLeft" >= 0 AND "outputLeft" >= 0 AND
        ("grant" IS NULL OR "grant" > 0) AND
        (NOT "userRead" OR ("grant" IS NOT NULL AND "privateOnly"))
    )
);
