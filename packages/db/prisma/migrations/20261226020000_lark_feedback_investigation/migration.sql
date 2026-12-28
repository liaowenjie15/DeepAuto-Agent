ALTER TABLE "LarkFeedbackChat"
    ADD COLUMN "windowSeconds" INTEGER NOT NULL DEFAULT 600,
    ADD COLUMN "maxInvestigations" INTEGER NOT NULL DEFAULT 5,
    ADD COLUMN "windowStartedAt" TIMESTAMP(3),
    ADD COLUMN "windowCount" INTEGER NOT NULL DEFAULT 0,
    ADD CONSTRAINT "LarkFeedbackChat_window_check" CHECK (
        "windowSeconds" > 0 AND "maxInvestigations" > 0
        AND (("windowStartedAt" IS NULL AND "windowCount" = 0)
            OR ("windowStartedAt" IS NOT NULL AND "windowCount" > 0))
    );

ALTER TABLE "RepositoryAnalysis"
    ADD COLUMN "feedbackAuthorizationId" TEXT,
    ADD CONSTRAINT "RepositoryAnalysis_feedbackAuthorizationId_fkey"
        FOREIGN KEY ("feedbackAuthorizationId") REFERENCES "GitHubAuthorizationSnapshot"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "RepositoryAnalysis_feedbackAuthorizationId_key"
    ON "RepositoryAnalysis"("feedbackAuthorizationId");
