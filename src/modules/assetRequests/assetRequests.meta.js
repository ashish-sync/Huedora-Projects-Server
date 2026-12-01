/**
 * AST-04 / AST-05 — Request One type catalog + approval matrix meta (W3).
 */

import {
  REQUEST_TYPES,
  LEGACY_REQUEST_TYPES,
  ALL_REQUEST_TYPES,
  REQUEST_TYPE_LABELS,
  REQUEST_STATUSES,
  OTHER_REQUEST_OPTIONS,
  ASSET_REQUIRED_TYPES,
  LOGISTICS_KINDS,
  LOGISTICS_MODES,
  LOGISTICS_PRIORITIES,
  HIRING_TYPES,
  HIRING_PROGRESS,
  HIRING_PROGRESS_LABELS,
} from './assetRequest.model.js';
import {
  APPROVER_KEYS,
  requiredApproverKeysForType,
  approvalRuleLabel,
} from './requestApproval.js';
import { TYPE_MANAGE_PERMISSION } from './requestAccess.js';

export function buildAssetRequestsMeta() {
  const approvalMatrix = {};
  for (const type of ALL_REQUEST_TYPES) {
    approvalMatrix[type] = {
      requiredApproverKeys: requiredApproverKeysForType(type),
      ruleLabel: approvalRuleLabel(type),
    };
  }
  return {
    version: 'asset-requests-meta-w3',
    requestTypes: REQUEST_TYPES,
    legacyRequestTypes: LEGACY_REQUEST_TYPES,
    allRequestTypes: ALL_REQUEST_TYPES,
    requestTypeLabels: REQUEST_TYPE_LABELS,
    requestStatuses: REQUEST_STATUSES,
    otherRequestOptions: OTHER_REQUEST_OPTIONS,
    assetRequiredTypes: ASSET_REQUIRED_TYPES,
    logisticsKinds: LOGISTICS_KINDS,
    logisticsModes: LOGISTICS_MODES,
    logisticsPriorities: LOGISTICS_PRIORITIES,
    hiringTypes: HIRING_TYPES,
    hiringProgress: HIRING_PROGRESS,
    hiringProgressLabels: HIRING_PROGRESS_LABELS,
    approverKeys: APPROVER_KEYS,
    approvalMatrix,
    typeManagePermission: TYPE_MANAGE_PERMISSION,
  };
}
