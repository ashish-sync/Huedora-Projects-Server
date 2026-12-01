import { CampRequest } from '../camps/camp.model.js';
import { LogisticsUsageEntry } from './logistics.model.js';
import { applyUsageInventoryEffect } from './logistics.usageInventory.js';

/** Map camp process → default inventory type label for usage rollups */
const PROCESS_INVENTORY = {
  'NT PRO - BNP': 'NTPro BNP Strips',
  Lipidocare: 'Lipid Strips',
  'Vitamin D3': 'Afias strips',
  Neuro: 'Neuro Consumable',
  BMD: 'BMD Report',
  Uroflow: 'Uroflow Consumable',
  Dietician: 'Dietician Kit',
};

let lastUsageSyncAt = 0;
const USAGE_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Ensure approved camps appear as usage rows (auto-updated from Camp Management).
 * Idempotent upsert by campRequestId. Debounced to avoid N+1 on every usage list hit.
 */
export async function syncUsageFromCamps({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastUsageSyncAt < USAGE_SYNC_MIN_INTERVAL_MS) {
    return { skipped: true, upserted: 0 };
  }
  lastUsageSyncAt = now;

  const camps = await CampRequest.find({
    isDeleted: false,
    status: { $in: ['Approved', 'Completed', 'Executed'] },
  });

  let upserted = 0;
  for (const camp of camps) {
    const campId = camp._id;
    if (!campId) continue;
    const existing = await LogisticsUsageEntry.findOne({
      campRequestId: campId,
      isDeleted: false,
    });

    const inventoryType =
      PROCESS_INVENTORY[camp.process] || camp.process || 'Camp consumable';
    const screenCount =
      Number(camp.screenCount ?? camp.actualPatients ?? camp.expectedPatients ?? camp.patients ?? 0) ||
      0;
    const wastage = Number(camp.wastage ?? camp.wastageQty ?? 0) || 0;

    const payload = {
      hcwId: String(camp.technicianContactId || camp.technicianNumber || '').trim(),
      hcwName: camp.technicianName || '',
      clientId: camp.clientId || null,
      clientName: camp.clientName || camp.requesterName || '',
      processName: camp.process || '',
      inventoryType,
      productName: inventoryType,
      doctorName: camp.doctorName || '',
      machineCity: camp.city || '',
      campDate: camp.campDate || '',
      screenCount: existing ? Number(existing.screenCount) || screenCount : screenCount,
      usedQty: existing ? Number(existing.usedQty) || screenCount : screenCount,
      wastage: existing ? Number(existing.wastage) || wastage : wastage,
      campRequestId: campId,
      source: 'camp',
      remark: existing?.remark || `Camp ${camp.requestKey || campId}`,
      isActive: true,
      isDeleted: false,
    };

    if (existing) {
      // Keep manual overrides for screenCount/wastage if already edited
      Object.assign(existing, {
        hcwId: payload.hcwId || existing.hcwId,
        hcwName: payload.hcwName || existing.hcwName,
        clientId: payload.clientId || existing.clientId || null,
        clientName: payload.clientName || existing.clientName,
        processName: payload.processName,
        inventoryType: existing.inventoryType || payload.inventoryType,
        productName: existing.productName || payload.productName,
        doctorName: payload.doctorName,
        machineCity: payload.machineCity,
        campDate: payload.campDate,
        source: 'camp',
      });
      await existing.save();
      // Ledger-only (no warehouse double-debit after Goods Issue)
      await applyUsageInventoryEffect(existing, null);
    } else {
      const created = await LogisticsUsageEntry.create({
        ...payload,
        appliedUsedQty: 0,
        appliedWastageQty: 0,
        consumeFromWarehouse: false,
      });
      await applyUsageInventoryEffect(created, null);
      upserted += 1;
    }
  }
  return { camps: camps.length, upserted };
}

export async function listUsageMerged() {
  await syncUsageFromCamps();
  return LogisticsUsageEntry.find({ isDeleted: false }).sort('-campDate');
}
