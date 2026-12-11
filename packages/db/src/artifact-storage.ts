import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { LarkTokenCipher } from './lark-token-cipher';

// Object names are random server values. User names and IDs never become paths.
export class PrivateArtifactStorage {
  private readonly root: string;
  constructor(
    root: string,
    private readonly cipher: LarkTokenCipher,
  ) {
    if (!root.startsWith('/') || resolve(root) === '/')
      throw new Error(
        'Artifact storage root must be an absolute private directory',
      );
    this.root = resolve(root);
  }
  private async directory() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.root);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (process.getuid && stat.uid !== process.getuid()) ||
      (await realpath(this.root)) !== this.root
    )
      throw new Error('Artifact storage root is not private');
    if ((stat.mode & 0o077) !== 0) await chmod(this.root, 0o700);
  }
  private path(key: string) {
    if (!/^[a-f0-9-]{36}$/.test(key))
      throw new Error('Invalid artifact object key');
    return join(this.root, `${key}.enc`);
  }
  async put(bytes: Buffer, context: string, reservedKey?: string) {
    if (!bytes.length || bytes.length > 20 * 1024 * 1024)
      throw new Error('Artifact size rejected');
    await this.directory();
    const objectKey = reservedKey ?? randomUUID();
    const file = await open(
      this.path(objectKey),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(
        this.cipher.encrypt(
          bytes.toString('base64'),
          `artifact-object.v1:${context}:${objectKey}`,
        ),
      );
      await file.sync();
    } finally {
      await file.close();
    }
    return {
      objectKey,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  async get(
    object: { objectKey: string; size: number; sha256: string },
    context: string,
  ) {
    await this.directory();
    const file = await open(
      this.path(object.objectKey),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > 40 * 1024 * 1024 ||
        object.size > 20 * 1024 * 1024
      )
        throw new Error('Artifact object rejected');
      const encrypted = await file.readFile('utf8');
      const bytes = Buffer.from(
        this.cipher.decrypt(
          encrypted,
          `artifact-object.v1:${context}:${object.objectKey}`,
        ),
        'base64',
      );
      if (
        bytes.length !== object.size ||
        createHash('sha256').update(bytes).digest('hex') !== object.sha256
      )
        throw new Error('Artifact integrity rejected');
      return bytes;
    } finally {
      await file.close();
    }
  }
  async remove(objectKey: string) {
    await this.directory();
    await unlink(this.path(objectKey)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw new Error('Artifact removal failed');
    });
  }
}
