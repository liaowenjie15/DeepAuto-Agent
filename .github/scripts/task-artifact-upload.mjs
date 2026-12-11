// Trusted collector only. Does not execute target files or accept remote URLs.
import { createHash } from 'node:crypto';
export async function uploadTaskReport(bytes, { executionId, gateway, slot = 1, name = 'DeepAuto-report.md' }) {
  if (process.env.DEEPAUTO_ARTIFACTS_ENABLED !== 'true') return null;
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 20 * 1024 * 1024 ||
    !/^[A-Za-z0-9_-]+$/.test(executionId) || !gateway?.startsWith('https://')) throw new Error('Artifact collector configuration rejected');
  const oidc = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=deepauto-actions`, {
    headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }, signal: AbortSignal.timeout(10_000),
  });
  if (!oidc.ok) throw new Error('Artifact identity unavailable');
  const { value } = await oidc.json();
  const manifest = { version: 'task-artifact.v1', name, mediaType: 'text/markdown', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  const response = await fetch(`${gateway.replace(/\/$/, '')}/github/actions/artifacts/${executionId}/session`, {
    method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${value}`, 'content-type': 'application/json' },
    body: JSON.stringify({ manifest, slot }), signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Artifact upload unavailable');
  const session = await response.json();
  if (!/^\/github\/actions\/artifacts\/uploads\/[A-Za-z0-9_-]+$/.test(session.uploadPath) || typeof session.accessToken !== 'string') throw new Error('Artifact session rejected');
  const uploaded = await fetch(`${gateway.replace(/\/$/, '')}${session.uploadPath}`, {
    method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/octet-stream' },
    body: bytes, signal: AbortSignal.timeout(30_000),
  });
  if (!uploaded.ok) throw new Error('Artifact upload outcome unknown');
  const result = await uploaded.json();
  if (!/^AR_[a-f0-9]{32}$/.test(result.publicId)) throw new Error('Artifact registration unavailable');
  return result.publicId;
}
