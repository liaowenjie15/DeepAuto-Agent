ALTER TYPE "InvocationSource" ADD VALUE 'INTERNAL';

ALTER TABLE "Execution" ADD COLUMN "answerText" TEXT;

ALTER TABLE "Execution" ADD CONSTRAINT "Execution_codex_smoke_completed_answer_check"
  CHECK (
    "capabilityId" <> 'codex.smoke.v1'
    OR "status" <> 'COMPLETED'
    OR (
      "answerText" IS NOT NULL
      AND char_length(btrim("answerText")) > 0
      AND char_length("answerText") <= 4000
    )
  );
