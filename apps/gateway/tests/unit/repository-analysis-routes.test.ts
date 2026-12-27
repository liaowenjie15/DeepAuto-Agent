import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  type AnalysisGatewayConfiguration,
  analysisModelRequestSchema,
  mountRepositoryAnalysisRoutes,
} from '../../src/repository-analysis-routes';

test('proxy rejects remote resources, tools, old response IDs and encrypted reasoning input', () => {
  for (const input of [
    [
      {
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'https://example.invalid/image' },
        ],
      },
    ],
    [{ role: 'user', content: [{ type: 'input_file', file_id: 'file-old' }] }],
    [{ type: 'reasoning', encrypted_content: 'opaque' }],
    [{ type: 'function_call_output', call_id: 'old', output: 'data' }],
  ])
    expect(analysisModelRequestSchema.safeParse({ input }).success).toBe(false);
  expect(
    analysisModelRequestSchema.safeParse({
      input: 'safe',
      previous_response_id: 'old',
    }).success,
  ).toBe(false);
  expect(
    analysisModelRequestSchema.safeParse({
      input: 'safe',
      tools: [{ type: 'web_search' }],
    }).success,
  ).toBe(false);
  expect(
    analysisModelRequestSchema.safeParse({
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'safe' }] },
      ],
      store: false,
    }).success,
  ).toBe(true);
});
test('disabled analysis does not obtain credentials or call upstream', async () => {
  let touched = false;
  const app = new Hono();
  mountRepositoryAnalysisRoutes(app, {
    enabled: false,
    oidcTrustPolicy: {
      repository: 'owner/repo',
      repositoryId: '42',
      audience: 'deepauto-actions',
      workflowRef:
        'owner/repo/.github/workflows/deepauto-analyze.yml@refs/heads/main',
      ref: 'refs/heads/main',
      eventName: 'workflow_dispatch',
    },
    issueReadToken: async () => {
      touched = true;
      throw new Error('unexpected');
    },
  } as unknown as AnalysisGatewayConfiguration);
  for (const path of [
    '/codex/analysis-proxy/v1/responses',
    '/github/actions/analyses/execution/bootstrap',
    '/github/actions/analyses/execution/supplements',
    '/github/actions/analyses/execution/repository/session',
  ]) {
    expect((await app.request(path, { method: 'POST' })).status).toBe(404);
  }
  expect(touched).toBe(false);
});
