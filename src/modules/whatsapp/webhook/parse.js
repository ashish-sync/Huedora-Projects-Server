/**
 * Normalise a Meta webhook payload into flat events. Pure — no I/O.
 *
 * Output:
 *   { inbound: [...], statuses: [...], templateUpdates: [...], errors: [...], ignored: n }
 */

function tsToIso(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return new Date().toISOString();
  return new Date(n * 1000).toISOString();
}

const MEDIA_TYPES = new Set(['image', 'document', 'audio', 'video', 'sticker']);

/** Extract display text + structured content from one inbound message. */
export function extractInboundContent(msg = {}) {
  const type = String(msg.type || 'unknown');
  const out = { type, text: '', media: null, interactive: null, location: null, reaction: null, contacts: null };
  switch (type) {
    case 'text':
      out.text = String(msg.text?.body || '');
      break;
    case 'button':
      out.text = String(msg.button?.text || '');
      out.interactive = { kind: 'quick_reply', id: String(msg.button?.payload || ''), title: out.text };
      break;
    case 'interactive': {
      const i = msg.interactive || {};
      const reply = i.button_reply || i.list_reply || i.nfm_reply || {};
      out.text = String(reply.title || reply.body || '');
      out.interactive = {
        kind: i.type || 'unknown',
        id: String(reply.id || ''),
        title: String(reply.title || ''),
        description: String(reply.description || ''),
      };
      break;
    }
    case 'location': {
      const l = msg.location || {};
      out.location = {
        latitude: Number(l.latitude),
        longitude: Number(l.longitude),
        name: String(l.name || ''),
        address: String(l.address || ''),
      };
      out.text = out.location.name || out.location.address || 'Shared a location';
      break;
    }
    case 'reaction':
      out.reaction = { messageId: String(msg.reaction?.message_id || ''), emoji: String(msg.reaction?.emoji || '') };
      out.text = out.reaction.emoji ? `Reacted ${out.reaction.emoji}` : 'Removed a reaction';
      break;
    case 'contacts':
      out.contacts = (msg.contacts || []).map((c) => ({ name: c.name?.formatted_name || '' }));
      out.text = `Shared ${out.contacts.length} contact(s)`;
      break;
    default:
      if (MEDIA_TYPES.has(type)) {
        const m = msg[type] || {};
        out.media = {
          id: String(m.id || ''),
          mimeType: String(m.mime_type || ''),
          sha256: String(m.sha256 || ''),
          caption: String(m.caption || ''),
          filename: String(m.filename || ''),
          voice: Boolean(m.voice),
        };
        out.text = out.media.caption || `[${type}]`;
      } else {
        out.text = `[${type} message]`;
      }
  }
  return out;
}

export function parseWebhookPayload(payload) {
  const result = { inbound: [], statuses: [], templateUpdates: [], errors: [], ignored: 0 };
  if (!payload || payload.object !== 'whatsapp_business_account') {
    result.ignored += 1;
    return result;
  }
  for (const entry of payload.entry || []) {
    const wabaId = String(entry.id || '');
    for (const change of entry.changes || []) {
      const field = String(change.field || '');
      const value = change.value || {};
      if (field === 'message_template_status_update') {
        result.templateUpdates.push({ wabaId, value });
        continue;
      }
      if (field !== 'messages') {
        result.ignored += 1;
        continue;
      }
      const phoneNumberId = String(value.metadata?.phone_number_id || '');
      const displayPhone = String(value.metadata?.display_phone_number || '');
      const profiles = new Map(
        (value.contacts || []).map((c) => [String(c.wa_id || ''), String(c.profile?.name || '')]),
      );
      for (const msg of value.messages || []) {
        if (!msg?.id || !msg?.from) continue;
        result.inbound.push({
          wabaId,
          phoneNumberId,
          displayPhone,
          wamid: String(msg.id),
          from: String(msg.from),
          profileName: profiles.get(String(msg.from)) || '',
          at: tsToIso(msg.timestamp),
          contextWamid: msg.context?.id ? String(msg.context.id) : null,
          content: extractInboundContent(msg),
          errors: msg.errors || null,
        });
      }
      for (const st of value.statuses || []) {
        if (!st?.id || !st?.status) continue;
        result.statuses.push({
          wabaId,
          phoneNumberId,
          wamid: String(st.id),
          status: String(st.status),
          at: tsToIso(st.timestamp),
          recipientId: String(st.recipient_id || ''),
          pricing: st.pricing
            ? {
              billable: st.pricing.billable !== false,
              pricingModel: String(st.pricing.pricing_model || ''),
              category: String(st.pricing.category || ''),
              type: String(st.pricing.type || ''),
            }
            : null,
          conversation: st.conversation
            ? {
              id: String(st.conversation.id || ''),
              originType: String(st.conversation.origin?.type || ''),
              expiresAt: st.conversation.expiration_timestamp ? tsToIso(st.conversation.expiration_timestamp) : null,
            }
            : null,
          errors: (st.errors || []).map((e) => ({
            code: String(e.code ?? ''),
            title: String(e.title || ''),
            message: String(e.message || e.error_data?.details || ''),
          })),
        });
      }
      for (const e of value.errors || []) {
        result.errors.push({ phoneNumberId, code: String(e.code ?? ''), title: String(e.title || ''), message: String(e.message || '') });
      }
    }
  }
  return result;
}
