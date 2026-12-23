import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  type ArtifactGatewayConfiguration,
  mountArtifactRoutes,
} from '../../src/artifact-routes';

test('disabled artifact endpoints do not query execution or read/write object bodies', async () => {
  const app = new Hono();
  mountArtifactRoutes(
    app,
    {} as never,
    {
      enabled: false,
      storageRoot: '/private/artifacts',
    } as ArtifactGatewayConfiguration,
  );
  expect(
    (
      await app.request('/github/actions/artifacts/execution/session', {
        method: 'POST',
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await app.request('/github/actions/artifacts/uploads/session', {
        method: 'POST',
      })
    ).status,
  ).toBe(404);
});
