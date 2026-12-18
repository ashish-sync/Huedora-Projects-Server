import { writeAudit } from '../../utils/audit.js';
import { WA_MODULE_ID } from './whatsapp.constants.js';

/**
 * Audit wrapper: always tags module 'whatsapp' (the generic matcher would otherwise file
 * whatsapp_template / whatsapp_contact rows under Master One). Never throws.
 */
export function waAudit({
  action,
  actor = null,
  entityType = null,
  entityId = null,
  message = null,
  after = null,
  before = null,
  result = 'SUCCESS',
  reason = null,
  requestMeta = {},
  source = null,
}) {
  const isSystem = !actor || actor.type === 'system';
  return writeAudit({
    action,
    actorId: isSystem ? null : actor.id || null,
    actorEmail: isSystem ? null : actor.email || null,
    actorType: isSystem ? 'SYSTEM' : 'USER',
    entityType,
    entityId: entityId == null ? null : String(entityId),
    message,
    after,
    before,
    result,
    reason,
    module: WA_MODULE_ID,
    source: source || (isSystem ? 'Automation' : 'UI'),
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null,
    requestId: requestMeta.requestId || null,
  }).catch(() => {});
}
