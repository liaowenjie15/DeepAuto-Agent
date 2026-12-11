import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Best effort only: no error, response body, token or user data is logged.
try {
  if (process.env.DEEPAUTO_PROGRESS_ENABLED !== 'true') process.exit(0);
  const [stateDirectory, phase, sequence] = process.argv.slice(2);
  const allowed = { EXECUTING: '1', CHECKING: '2', DELIVERING: '3' };
  if (!stateDirectory || allowed[phase] !== sequence) process.exit(0);
  const {
    DEEPAUTO_GATEWAY_URL: base,
    EXECUTION_ID: executionId,
    ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken,
  } = process.env;
  if (
    !base?.startsWith('https://') ||
    !executionId ||
    !requestUrl ||
    !requestToken
  )
    process.exit(0);
  const attemptId = (
    await readFile(join(stateDirectory, 'attempt-id'), 'utf8')
  ).trim();
  if (!attemptId || attemptId.length > 128) process.exit(0);
  const oidcUrl = new URL(requestUrl);
  oidcUrl.searchParams.set('audience', 'deepauto-execution-progress-v1');
  const oidc = await fetch(oidcUrl, {
    headers: { Authorization: `Bearer ${requestToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!oidc.ok) process.exit(0);
  const token = (await oidc.json()).value;
  if (typeof token !== 'string') process.exit(0);
  const body = JSON.stringify({
    schemaVersion: 1,
    attemptId,
    sequence: Number(sequence),
    phase,
  });
  const endpoint = `${base.replace(/\/$/, '')}/github/actions/executions/${encodeURIComponent(executionId)}/progress`;
  await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
} catch {
  // Progress transport never reruns or fails the execution.
}
