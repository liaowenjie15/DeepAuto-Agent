-- 只为新受理的任务固定当前预算。没有定制预算的租户沿用产品上限，旧执行不回填。
ALTER TABLE "LarkOfficePolicy" ADD COLUMN "budget" JSONB;
ALTER TABLE "LarkOfficeRun" ADD COLUMN "budget" JSONB;
