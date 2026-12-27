ALTER TYPE "LarkMessageKind" ADD VALUE 'SUPPLEMENT';
CREATE TYPE "LarkSupplementState" AS ENUM ('PENDING', 'PROCESSING', 'CONSUMED', 'NOT_INCLUDED', 'UNKNOWN');

ALTER TABLE "LarkMessage"
    ADD COLUMN "acceptingSupplements" BOOLEAN,
    ADD COLUMN "supplementTargetId" TEXT,
    ADD COLUMN "supplementState" "LarkSupplementState",
    ADD CONSTRAINT "LarkMessage_supplementTargetId_fkey"
        FOREIGN KEY ("supplementTargetId") REFERENCES "LarkMessage"("id") ON DELETE NO ACTION ON UPDATE CASCADE,
    ADD CONSTRAINT "LarkMessage_supplement_check" CHECK (
        ("kind"::text = 'SUPPLEMENT' AND "processingState" = 'RECORDED'
            AND "supplementState" IS NOT NULL AND "acceptingSupplements" IS NULL
            AND ("supplementTargetId" IS NOT NULL OR "supplementState" = 'NOT_INCLUDED')
            AND "supplementTargetId" IS DISTINCT FROM "id")
        OR ("kind"::text <> 'SUPPLEMENT' AND "supplementTargetId" IS NULL AND "supplementState" IS NULL)
    ),
    ADD CONSTRAINT "LarkMessage_supplement_window_check" CHECK (
        "acceptingSupplements" IS NULL OR ("kind" IN ('CHAT', 'CONVERSATION')
            AND "processingState" = 'CLAIMED' AND "cancelledAt" IS NULL)
    );

CREATE INDEX "LarkMessage_supplements_idx" ON "LarkMessage"("supplementTargetId", "supplementState", "ingressSequence");
