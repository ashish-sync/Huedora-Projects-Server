import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearPersistenceCache,
  configurePersistence,
  hydratePersistence,
  saveCollection,
} from '../../store/persistence.js';
import {
  canonicalizeClientMasterServiceModel,
  campRequiresDeviceAllocation,
  DEVICE_SERVICE_MODELS,
} from './serviceModel.js';
import { computeDeviceAllocationStatus } from './reservationLedger.js';
import {
  assertCampApproveDeviceReady,
  assertCampOperationalDeviceReady,
} from './campDeviceCoordinator.js';

test('Service Model HCW + Device Light/Heavy maps to hcw_and_device', () => {
  assert.equal(
    canonicalizeClientMasterServiceModel('HCW + Device (Light Device)'),
    DEVICE_SERVICE_MODELS.HCW_AND_DEVICE,
  );
  assert.equal(
    canonicalizeClientMasterServiceModel('HCW + Device (Heavy Device)'),
    DEVICE_SERVICE_MODELS.HCW_AND_DEVICE,
  );
});

test('Service Model HCW Only / Rented are non-device', () => {
  assert.equal(
    canonicalizeClientMasterServiceModel('HCW Only'),
    DEVICE_SERVICE_MODELS.HCW_ONLY,
  );
  assert.equal(
    canonicalizeClientMasterServiceModel('Rented'),
    DEVICE_SERVICE_MODELS.HCW_ONLY,
  );
  assert.equal(
    campRequiresDeviceAllocation({ serviceModelCanonical: 'hcw_only' }),
    false,
  );
});

test('programme device rows alone do not make HCW Only a device camp', () => {
  const status = computeDeviceAllocationStatus(
    {
      serviceModelCanonical: 'hcw_only',
      serviceModelMappingStatus: 'mapped',
      deviceRequirementsSnapshot: [
        { deviceMasterId: 'd1', qty: 1, mandatory: true },
      ],
    },
    [],
  );
  assert.equal(status, 'not_required');
});

test('HCW + Device without confirmed reservations stays pending', () => {
  const status = computeDeviceAllocationStatus(
    {
      serviceModelCanonical: 'hcw_and_device',
      serviceModelMappingStatus: 'mapped',
      deviceRequirementsSnapshot: [
        { deviceMasterId: 'd1', qty: 1, mandatory: true },
      ],
    },
    [],
  );
  assert.equal(status, 'pending');
});

test('assertCampApproveDeviceReady clears stale device requirement when Client Master Service Model is HCW Only', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-model-approve-'));
  try {
    configurePersistence({ backend: 'file', dataDirectory: tempDir });
    await hydratePersistence();
    clearPersistenceCache();

    await saveCollection('camp_ops_client_masters', [
      {
        _id: 'cm-hcw-only',
        clientId: 'client-1',
        clientName: 'Alpha Pharma',
        programName: 'Cardiology',
        campName: 'BMD',
        campType: 'HCW Only',
        isActive: true,
        isDeleted: false,
      },
      {
        _id: 'cm-with-device',
        clientId: 'client-2',
        clientName: 'Beta Pharma',
        programName: 'Ortho',
        campName: 'BMD',
        campType: 'HCW + Device (Light Device)',
        isActive: true,
        isDeleted: false,
      },
    ], { allowDestructiveSync: true });
    await saveCollection('device_reservations', [], { allowDestructiveSync: true });

    // Stale camp still carries hcw_and_device + pending from an older save, while Client Master is HCW Only.
    const staleHcwOnlyCamp = {
      _id: 'camp-1',
      clientId: 'client-1',
      clientName: 'Alpha Pharma',
      campaignType: 'Cardiology',
      campaignName: 'BMD',
      serviceModelCanonical: 'hcw_and_device',
      serviceModelMappingStatus: 'mapped',
      deviceAllocationStatus: 'pending',
      deviceRequirementsSnapshot: [{ deviceMasterId: 'd1', qty: 1, mandatory: true }],
      isDeleted: false,
    };

    const status = await assertCampApproveDeviceReady(staleHcwOnlyCamp);
    assert.equal(status, 'not_required');
    assert.equal(staleHcwOnlyCamp.serviceModelCanonical, 'hcw_only');
    assert.equal(staleHcwOnlyCamp.deviceAllocationStatus, 'not_required');
    assert.deepEqual(staleHcwOnlyCamp.deviceRequirementsSnapshot, []);

    // Fallback by clientName when clientId is missing on legacy camp.
    const nameOnlyHcwCamp = {
      _id: 'camp-1b',
      clientId: '',
      clientName: 'Alpha Pharma',
      campaignType: 'Cardiology',
      campaignName: 'BMD',
      serviceModelCanonical: 'hcw_and_device',
      deviceAllocationStatus: 'pending',
      isDeleted: false,
    };
    const statusByName = await assertCampApproveDeviceReady(nameOnlyHcwCamp);
    assert.equal(statusByName, 'not_required');
    assert.equal(nameOnlyHcwCamp.serviceModelCanonical, 'hcw_only');

    // Camp with HCW + Device master and 0 confirmed reservations still blocks approval.
    const deviceCamp = {
      _id: 'camp-2',
      clientId: 'client-2',
      clientName: 'Beta Pharma',
      campaignType: 'Ortho',
      campaignName: 'BMD',
      serviceModelCanonical: 'hcw_and_device',
      serviceModelMappingStatus: 'mapped',
      deviceAllocationStatus: 'pending',
      isDeleted: false,
    };
    await assert.rejects(
      () => assertCampApproveDeviceReady(deviceCamp),
      (err) => err?.code === 'MANDATORY_ALLOCATION_INCOMPLETE' && err?.status === 400,
    );
  } finally {
    clearPersistenceCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('assertCampOperationalDeviceReady clears stale device requirement when Client Master Service Model is HCW Only', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'service-model-execute-'));
  try {
    configurePersistence({ backend: 'file', dataDirectory: tempDir });
    await hydratePersistence();
    clearPersistenceCache();

    await saveCollection('camp_ops_client_masters', [
      {
        _id: 'cm-hcw-only-exec',
        clientId: 'client-1',
        clientName: 'Alpha Pharma',
        programName: 'Cardiology',
        campName: 'BMD',
        campType: 'HCW Only',
        isActive: true,
        isDeleted: false,
      },
      {
        _id: 'cm-with-device-exec',
        clientId: 'client-2',
        clientName: 'Beta Pharma',
        programName: 'Ortho',
        campName: 'BMD',
        campType: 'HCW + Device (Light Device)',
        isActive: true,
        isDeleted: false,
      },
    ], { allowDestructiveSync: true });
    await saveCollection('device_reservations', [], { allowDestructiveSync: true });

    const staleHcwOnlyCamp = {
      _id: 'camp-exec-1',
      clientId: 'client-1',
      clientName: 'Alpha Pharma',
      campaignType: 'Cardiology',
      campaignName: 'BMD',
      serviceModelCanonical: 'hcw_and_device',
      serviceModelMappingStatus: 'mapped',
      deviceAllocationStatus: 'pending',
      deviceRequirementsSnapshot: [{ deviceMasterId: 'd1', qty: 1, mandatory: true }],
      isDeleted: false,
    };

    const status = await assertCampOperationalDeviceReady(staleHcwOnlyCamp);
    assert.equal(status, 'not_required');
    assert.equal(staleHcwOnlyCamp.serviceModelCanonical, 'hcw_only');
    assert.equal(staleHcwOnlyCamp.deviceAllocationStatus, 'not_required');
    assert.deepEqual(staleHcwOnlyCamp.deviceRequirementsSnapshot, []);

    const deviceCamp = {
      _id: 'camp-exec-2',
      clientId: 'client-2',
      clientName: 'Beta Pharma',
      campaignType: 'Ortho',
      campaignName: 'BMD',
      serviceModelCanonical: 'hcw_and_device',
      serviceModelMappingStatus: 'mapped',
      deviceAllocationStatus: 'pending',
      deviceRequirementsSnapshot: [{ deviceMasterId: 'd1', qty: 1, mandatory: true }],
      isDeleted: false,
    };
    await assert.rejects(
      () => assertCampOperationalDeviceReady(deviceCamp),
      (err) => err?.code === 'MANDATORY_ALLOCATION_INCOMPLETE'
        && err?.message === 'Mandatory devices must be allocated before this stage'
        && err?.status === 400,
    );
  } finally {
    clearPersistenceCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
