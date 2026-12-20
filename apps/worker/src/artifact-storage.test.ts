import { expect, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLarkTokenCipher, PrivateArtifactStorage } from '@deepauto/db';

test('encrypts immutable bodies, binds scope and rejects traversal, tampering and symlinks', async () => {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), 'deepauto-artifact-test-'),
  );
  const cipher = createLarkTokenCipher(Buffer.alloc(32, 12).toString('base64'));
  const storage = new PrivateArtifactStorage(root, cipher);
  try {
    const body = Buffer.from('fixture report');
    const object = await storage.put(body, 'workspace:actor:artifact');
    expect(
      await readFile(join(root, `${object.objectKey}.enc`), 'utf8'),
    ).not.toContain('fixture report');
    expect(await storage.get(object, 'workspace:actor:artifact')).toEqual(body);
    await expect(storage.get(object, 'another-workspace')).rejects.toThrow();
    await expect(
      storage.get(
        { ...object, sha256: '0'.repeat(64) },
        'workspace:actor:artifact',
      ),
    ).rejects.toThrow();
    await expect(
      storage.get(
        { ...object, objectKey: '../outside' },
        'workspace:actor:artifact',
      ),
    ).rejects.toThrow();
    const alias = '00000000-0000-4000-8000-000000000000';
    await symlink(
      join(root, `${object.objectKey}.enc`),
      join(root, `${alias}.enc`),
    );
    await expect(
      storage.get({ ...object, objectKey: alias }, 'workspace:actor:artifact'),
    ).rejects.toThrow();
    await storage.remove(object.objectKey);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
