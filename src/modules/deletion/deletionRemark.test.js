import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  requireDeletionReason,
  stampSoftDeleted,
  commitUserSoftDeletion,
  commitUserHardDeletion,
  commitTrustedInternalSoftDeletion,
  TRUSTED_INTERNAL_DELETION,
  DELETION_HISTORY_COLLECTION,
} from './deletionRemark.js';
import { AppError } from '../../utils/helpers.js';
import { resetAllCollections, loadCollection, upsertDocument } from '../../store/persistence.js';
import './deletionHistory.model.js';

describe('deletionRemark', () => {
  beforeEach(async () => {
    await resetAllCollections();
  });

  afterEach(async () => {
    await resetAllCollections();
  });

  it('requireDeletionReason rejects missing or short remarks', () => {
    assert.throws(
      () => requireDeletionReason({ body: {} }),
      (err) => err instanceof AppError && err.code === 'DELETION_REASON_REQUIRED',
    );
    assert.throws(
      () => requireDeletionReason({ body: { deletionReason: 'no' } }),
      (err) => err instanceof AppError && err.code === 'DELETION_REASON_TOO_SHORT',
    );
    assert.equal(
      requireDeletionReason({ body: { deletionReason: '  Valid remark  ' } }),
      'Valid remark',
    );
  });

  it('requireDeletionReason ignores legacy reason field', () => {
    assert.throws(
      () => requireDeletionReason({ body: { reason: 'Legacy reason field' } }),
      (err) => err instanceof AppError && err.code === 'DELETION_REASON_REQUIRED',
    );
  });

  it('commitUserSoftDeletion writes entity + history atomically and keeps history on re-delete', async () => {
    const id = 'c1';
    await upsertDocument('contacts', {
      _id: id,
      name: 'A',
      isDeleted: false,
      deletedAt: null,
      deletedBy: null,
      deletionReason: '',
    });

    const doc = {
      _id: id,
      name: 'A',
      isDeleted: false,
      deletedAt: null,
      deletedBy: null,
      deletionReason: '',
      isActive: true,
    };
    const req = {
      user: { _id: 'u1', email: 'a@test' },
      requestId: 'r1',
      body: { deletionReason: 'Duplicate entry cleanup' },
    };

    await commitUserSoftDeletion({
      req,
      collection: 'contacts',
      doc,
      before: { ...doc },
      module: 'contacts',
      entityType: 'Contact',
      action: 'CONTACT.DELETE',
    });

    const contacts = await loadCollection('contacts');
    const row = contacts.find((c) => c._id === id);
    assert.equal(row.isDeleted, true);
    assert.equal(row.deletionReason, 'Duplicate entry cleanup');
    assert.equal(row.isActive, false);

    let history = await loadCollection(DELETION_HISTORY_COLLECTION);
    assert.equal(history.length, 1);
    assert.equal(history[0].deletionReason, 'Duplicate entry cleanup');
    assert.equal(history[0].entityId, id);

    // Simulate restore (clear soft-delete only — history stays)
    row.isDeleted = false;
    row.deletedAt = null;
    row.deletedBy = null;
    await upsertDocument('contacts', row, { replace: true });

    const doc2 = { ...row, isDeleted: false, isActive: true };
    await commitUserSoftDeletion({
      req: {
        ...req,
        body: { deletionReason: 'Second deletion after restore' },
        requestId: 'r2',
      },
      collection: 'contacts',
      doc: doc2,
      before: { ...doc2 },
      module: 'contacts',
      entityType: 'Contact',
      action: 'CONTACT.DELETE',
    });

    history = await loadCollection(DELETION_HISTORY_COLLECTION);
    assert.equal(history.length, 2);
    assert.ok(history.every((h) => h.entityId === id));
  });

  it('commitUserHardDeletion records history before remove', async () => {
    const id = 'h1';
    await upsertDocument('entity_watches', {
      _id: id,
      name: 'watch',
    });
    const doc = { _id: id, name: 'watch' };
    await commitUserHardDeletion({
      req: {
        user: { _id: 'u1', email: 'a@test' },
        body: { deletionReason: 'User requested unfollow' },
        requestId: 'r3',
      },
      collection: 'entity_watches',
      doc,
      module: 'notifications',
      entityType: 'EntityWatch',
      action: 'ENTITY_WATCH.DELETE',
    });
    const left = await loadCollection('entity_watches');
    assert.equal(left.find((r) => r._id === id), undefined);
    const history = await loadCollection(DELETION_HISTORY_COLLECTION);
    assert.equal(history.length, 1);
    assert.equal(history[0].deletionKind, 'hard');
  });

  it('trusted internal soft-delete rejects without trust token', async () => {
    const doc = { _id: 'x', isDeleted: false };
    await assert.rejects(
      () => commitTrustedInternalSoftDeletion({
        trustToken: null,
        collection: 'contacts',
        doc,
      }),
      (err) => err instanceof AppError && err.code === 'INTERNAL_DELETE_FORBIDDEN',
    );
    await commitTrustedInternalSoftDeletion({
      trustToken: TRUSTED_INTERNAL_DELETION,
      collection: 'contacts',
      doc: { _id: 'x', isDeleted: false, isActive: true },
    });
    const history = await loadCollection(DELETION_HISTORY_COLLECTION);
    assert.equal(history.length, 0);
  });

  it('stampSoftDeleted sets flags', () => {
    const doc = { isDeleted: false, isActive: true };
    stampSoftDeleted(doc, { actorId: 'u1', deletionReason: 'Because' });
    assert.equal(doc.isDeleted, true);
    assert.equal(doc.isActive, false);
    assert.equal(doc.deletedBy, 'u1');
    assert.equal(doc.deletionReason, 'Because');
  });
});
