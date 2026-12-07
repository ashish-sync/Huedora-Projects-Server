import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalizeClientMasterServiceModel,
  campRequiresDeviceAllocation,
  DEVICE_SERVICE_MODELS,
} from './serviceModel.js';
import { computeDeviceAllocationStatus } from './reservationLedger.js';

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
