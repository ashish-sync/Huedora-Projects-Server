import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configurePersistence } from '../../store/persistence.js';
import { runBuzzCleanupSuite } from './buzzQuarterlyCleanup.suite.js';

// Its own folder: the clean-up erases every old post it finds.
configurePersistence({ dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'buzz-cleanup-')) });
runBuzzCleanupSuite();
