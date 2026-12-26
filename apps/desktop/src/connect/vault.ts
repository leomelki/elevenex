import { safeStorage } from 'electron';
import { readFile, rm } from 'node:fs/promises';
import { AtomicJsonFile } from '../atomic-json-file';

export function deviceStore(path: string) {
  const file = new AtomicJsonFile(path, 32768);
  async function check() {
    if (!await safeStorage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))) {
      throw new Error('A secure system keychain is required.');
    }
  }
  return {
    async load() {
      const encrypted = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (encrypted === null) return null;
      await check();
      return (await safeStorage.decryptStringAsync(Buffer.from(encrypted, 'base64'))).result;
    },
    async save(value: string | null) {
      if (value === null) return rm(path, { force: true });
      await check();
      await file.write((await safeStorage.encryptStringAsync(value)).toString('base64'));
    },
  };
}
