-- CreateTable
CREATE TABLE "LarkOfficeRun" (
    "messageId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "phase" TEXT NOT NULL DEFAULT 'QUEUED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "availableAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "deadlineAt" TIMESTAMP(3) NOT NULL,
    "leaseOwner" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "nextProgressAt" TIMESTAMP(3),
    "pending" INTEGER NOT NULL DEFAULT 0,
    "steps" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "usedScopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "accepting" BOOLEAN NOT NULL DEFAULT true,
    "privateOnly" BOOLEAN NOT NULL DEFAULT false,
    "coverage" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "reason" TEXT,

    CONSTRAINT "LarkOfficeRun_pkey" PRIMARY KEY ("messageId")
);

-- CreateIndex
CREATE INDEX "LarkOfficeRun_availableAt_messageId_idx" ON "LarkOfficeRun"("availableAt", "messageId");

-- CreateIndex
CREATE INDEX "LarkOfficeRun_leaseUntil_idx" ON "LarkOfficeRun"("leaseUntil");

-- CreateIndex
CREATE INDEX "LarkOfficeRun_deadlineAt_idx" ON "LarkOfficeRun"("deadlineAt");

-- CreateIndex
CREATE INDEX "LarkOfficeRun_nextProgressAt_idx" ON "LarkOfficeRun"("nextProgressAt");

-- AddForeignKey
ALTER TABLE "LarkOfficeRun" ADD CONSTRAINT "LarkOfficeRun_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "LarkMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 领取与排队互斥，过期代次不能将负数记回预算。
ALTER TABLE "LarkOfficeRun" ADD CONSTRAINT "LarkOfficeRun_lease_check" CHECK (
    ("leaseOwner" IS NULL) = ("leaseUntil" IS NULL)
    AND ("availableAt" IS NULL OR "leaseOwner" IS NULL)
    AND "generation" BETWEEN 1 AND 3
    AND "pending" >= 0 AND "steps" >= 0 AND "inputTokens" >= 0 AND "outputTokens" >= 0
);
