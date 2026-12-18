import test from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configurePersistence, hydratePersistence } from '../../store/persistence.js';
import { runPaymentLedgerSuite } from './paymentLedger.suite.js';

const dirs = [];
test.after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

runPaymentLedgerSuite({
  async connect() {
    const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-ledger-'));
    dirs.push(dataDirectory);
    configurePersistence({ backend: 'file', dataDirectory });
    await hydratePersistence();
  },
});
