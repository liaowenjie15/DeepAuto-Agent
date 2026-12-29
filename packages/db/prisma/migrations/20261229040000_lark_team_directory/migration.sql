-- 重名由查询时消歧。旧消息没有可核实的提及关系，不从正文回填。
ALTER TABLE "WorkspaceMember" ADD COLUMN "displayName" TEXT;
ALTER TABLE "LarkMessage" ADD COLUMN "mentions" JSONB;
