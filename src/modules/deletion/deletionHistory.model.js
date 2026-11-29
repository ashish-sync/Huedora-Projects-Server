import { defineCollection } from '../../store/filedb.js';

/**
 * Append-only user-initiated deletion history.
 * Survives entity restore and repeated soft-deletes of the same record.
 */
export const DeletionHistory = defineCollection('deletion_history', {
  at: null,
  userId: null,
  userEmail: null,
  module: '',
  entityType: '',
  entityId: null,
  action: '',
  deletionReason: '',
  deletionKind: 'soft', // soft | hard
  requestId: null,
  source: 'UI',
  beforeSnapshot: null,
});
