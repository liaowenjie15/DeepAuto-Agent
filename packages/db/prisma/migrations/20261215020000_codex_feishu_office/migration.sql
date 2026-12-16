ALTER TYPE "LarkMessageKind" ADD VALUE 'CODEX_FEISHU_OFFICE';

ALTER TABLE "LarkWriteConfirmation"
  ADD COLUMN "officeCodeHash" TEXT,
  ADD COLUMN "officePreviousCodeHash" TEXT,
  ADD COLUMN "officeOperationId" TEXT,
  ADD COLUMN "officeOutcome" "LarkToolOperationState",
  ADD CONSTRAINT "LarkWriteConfirmation_officeOperationId_fkey"
    FOREIGN KEY ("officeOperationId") REFERENCES "LarkToolOperation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "LarkWriteConfirmation_officeCodeHash_key" ON "LarkWriteConfirmation"("officeCodeHash");
CREATE UNIQUE INDEX "LarkWriteConfirmation_officePreviousCodeHash_key" ON "LarkWriteConfirmation"("officePreviousCodeHash");
CREATE UNIQUE INDEX "LarkWriteConfirmation_officeOperationId_key" ON "LarkWriteConfirmation"("officeOperationId");
