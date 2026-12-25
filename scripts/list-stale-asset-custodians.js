/**
 * List assets in Tylo Office or Client / Rented custody that still show a person as custodian.
 * Read-only: it opens its own connection because connectDb() tidies camp records on MongoDB.
 *
 * Usage (from server/):
 *   node scripts/list-stale-asset-custodians.js                      the store set in .env
 *   USE_MONGOOSE=true node scripts/list-stale-asset-custodians.js    the MongoDB in MONGODB_URI
 */
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { env } from '../src/config/env.js';
import { dataDir } from '../src/config/paths.js';
import { describeMongoTarget, formatMongoConnectError, prepareMongoUri } from '../src/config/mongoUri.js';
import {
  custodyRequiresCustodianContact,
  normalizeDeviceCustody,
} from '../src/modules/devices/device.constants.js';

const text = (value) => String(value ?? '').trim();

/**
 * leftBehind: the latest custody change moved the asset away from a person without naming a new one.
 * checkByHand: a person is shown but the history does not say why (imports, agreements, older edits).
 */
export function findStaleCustodians({ assets = [], contacts = [], events = [] }) {
  const contactNames = new Map(contacts.map((c) => [String(c._id), text(c.name)]));
  const latest = new Map();
  for (const event of events) {
    if (event.eventType !== 'CUSTODY_CHANGE') continue;
    const id = String(event.assetId);
    if (!latest.has(id) || text(event.at) > text(latest.get(id).at)) latest.set(id, event);
  }

  const leftBehind = [];
  const checkByHand = [];
  for (const asset of assets) {
    const custody = normalizeDeviceCustody(asset.custody);
    if (asset.isDeleted || !custody || custodyRequiresCustodianContact(custody)) continue;
    const contactId = text(asset.contactId);
    if (!contactId && !text(asset.hcwId) && !text(asset.custodianName) && !text(asset.custodianContact)) continue;

    const event = latest.get(String(asset._id));
    const movedFromPerson = Boolean(event)
      && custodyRequiresCustodianContact(event.fromCustody)
      && normalizeDeviceCustody(event.toCustody) === custody
      && !text(event.toContactId);
    const row = {
      serial: text(asset.serialNumber),
      asset: text(asset.deviceNameSnapshot),
      custody,
      custodian: text(asset.custodianName) || contactNames.get(contactId) || '(no name)',
      city: text(asset.location?.city),
      agreement: asset.activeAgreementId ? 'active' : '',
      movedOn: movedFromPerson ? text(event.at).slice(0, 10) : '',
      movedBy: movedFromPerson ? text(event.actorName) : '',
    };
    // An active agreement may mean the person really does hold it
    (movedFromPerson && !asset.activeAgreementId ? leftBehind : checkByHand).push(row);
  }
  const bySerial = (a, b) => a.serial.localeCompare(b.serial);
  return { leftBehind: leftBehind.sort(bySerial), checkByHand: checkByHand.sort(bySerial) };
}

async function readFromMongo() {
  const mongoose = (await import('mongoose')).default;
  const uri = prepareMongoUri(env.mongoUriRaw || env.mongoUri, { isProd: env.isProd });
  const { host, database } = describeMongoTarget(uri);
  console.log(`Reading MongoDB: ${host} / ${database}`);
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000, maxPoolSize: 2 });
    const read = (name, filter, fields) => mongoose.connection.db.collection(`tylo_${name}`)
      .find(filter).project(Object.fromEntries(fields.map((f) => [f, 1]))).toArray();
    return {
      assets: await read('assets', { isDeleted: { $ne: true } }, [
        'serialNumber', 'deviceNameSnapshot', 'custody', 'contactId', 'hcwId', 'custodianName',
        'custodianContact', 'location', 'activeAgreementId',
      ]),
      contacts: await read('contacts', {}, ['name']),
      events: await read('asset_events', { eventType: 'CUSTODY_CHANGE' }, [
        'assetId', 'at', 'eventType', 'fromCustody', 'toCustody', 'toContactId', 'actorName',
      ]),
    };
  } catch (err) {
    throw formatMongoConnectError(err, uri);
  } finally {
    await mongoose.disconnect();
  }
}

function readFromFiles() {
  console.log(`Reading local data folder: ${dataDir}`);
  if (!fs.existsSync(path.join(dataDir, 'assets.json'))) throw new Error(`No assets.json in ${dataDir}`);
  const read = (name) => {
    const file = path.join(dataDir, `${name}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  };
  return { assets: read('assets'), contacts: read('contacts'), events: read('asset_events') };
}

async function main() {
  const data = env.useMongoose ? await readFromMongo() : readFromFiles();
  const { leftBehind, checkByHand } = findStaleCustodians(data);
  console.log(`Checked ${data.assets.filter((a) => !a.isDeleted).length} assets. Nothing was changed.`);

  console.log(`\nLeft behind after a return: ${leftBehind.length}`);
  if (leftBehind.length) console.table(leftBehind);
  console.log(`\nCheck by hand, the custodian may be right: ${checkByHand.length}`);
  if (checkByHand.length) console.table(checkByHand);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
