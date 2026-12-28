import test from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence, hydratePersistence } from '../store/persistence.js';
import { runTextSearchSuite } from './textSearch.suite.js';

const dirs = [];
test.after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

runTextSearchSuite({
  async connect() {
    const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'text-search-'));
    dirs.push(dataDirectory);
    configurePersistence({ backend: 'file', dataDirectory });
    await hydratePersistence();
  },
});
