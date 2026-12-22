-- Legacy invocations have no proof of the original author. Leave them NULL.
ALTER TABLE "Invocation"
  ADD COLUMN "githubCommentAuthorId" TEXT,
  ADD CONSTRAINT "Invocation_github_comment_author_check" CHECK (
    "githubCommentAuthorId" IS NULL OR "githubCommentAuthorId" ~ '^[1-9][0-9]*$'
  );

-- A replay or an account rebind must never replace (or backfill) this fact.
CREATE FUNCTION prevent_github_comment_author_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'GITHUB_COMMENT_AUTHOR_IMMUTABLE' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER "Invocation_github_comment_author_immutable"
  BEFORE UPDATE OF "githubCommentAuthorId" ON "Invocation"
  FOR EACH ROW
  WHEN (OLD."githubCommentAuthorId" IS DISTINCT FROM NEW."githubCommentAuthorId")
  EXECUTE FUNCTION prevent_github_comment_author_change();
