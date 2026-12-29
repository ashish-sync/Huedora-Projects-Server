import fs from 'fs';
import os from 'os';
import path from 'path';
import { clearPersistenceCache, configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { runPackageSuite } from './logistics.package.suite.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-'));
runPackageSuite({
  async connect() {
    configurePersistence({ backend: 'file', dataDirectory: dir });
    await hydratePersistence();
  },
  close() {
    clearPersistenceCache();
    fs.rmSync(dir, { recursive: true, force: true });
  },
});
