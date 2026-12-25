import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

export * from './authorization';
export * from './conversation-context';
export * from './conversation-plan';
export * from './conversation-receipt';
export * from './credential-claim';
export * from './execution-binding';
export * from './execution-control';
export * from './execution-progress';
export * from './execution-service';
export * from './execution-user-control';
export * from './generated/prisma/client';
export * from './github-automation';
export * from './github-oauth';
export * from './invocation-service';
export * from './job-lifecycle';
export * from './job-queue';
export * from './lark-base-draft';
export * from './lark-doc-comment';
export * from './lark-doc-plan';
export * from './lark-message';
export * from './lark-notification';
export * from './lark-oauth';
export * from './lark-office-execution';
export * from './lark-pull-request';
export * from './lark-task-control';
export * from './lark-task-control-command';
export * from './lark-token-cipher';
export * from './lark-tool-operation';
export * from './lark-write-confirmation';
export * from './pr-merge';
export * from './pr-review-dispatch';
export * from './pr-review-execution';
export * from './pr-review-publication';
export * from './queued-execution';
export * from './test-environment';

export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
}

export * from './artifact-storage';
export * from './artifact-transfer';
export * from './attachment-retention';
export * from './attachment-safety';
export * from './lark-attachment';
export * from './lark-repository-analysis';
export * from './repository-analysis-execution';
export * from './task-artifact';
