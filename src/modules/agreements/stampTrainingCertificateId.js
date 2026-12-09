import fs from 'fs';
import path from 'path';
import { AgreementDocument } from './agreement.model.js';
import { agreementUploadRoot } from './agreementPdf.js';
import { persistSignedAgreementPdf } from './agreementSignedDocument.js';
import { AUTO_CERTIFICATE_PREVIEW_VALUE } from '../templates/systemPlaceholders.js';
import { readDocxBuffer, repackDocxDocumentXml } from '../templates/docxPlaceholders.js';
import { normalizeCertificateId } from '../proof/proofCertificateId.js';

/**
 * Draft Auto-certificate markers baked into filled Word/PDF at create/preview.
 * Replaced with the Document One CRT-###### Certificate ID.
 */
export function buildCertificateIdStampPatterns(certificateId) {
  const id = normalizeCertificateId(certificateId);
  if (!id) return [];
  const pending = String(AUTO_CERTIFICATE_PREVIEW_VALUE || 'PENDING');
  return [
    'CRTPENDING',
    'CRT-PENDING',
    'CRT PENDING',
    `CRT${pending}`,
    `CRT-${pending}`,
    `CRT ${pending}`,
    pending,
  ];
}

export function stampCertificateIdInText(text = '', certificateId = '') {
  const id = normalizeCertificateId(certificateId);
  if (!id) return String(text || '');
  let next = String(text || '');
  for (const marker of buildCertificateIdStampPatterns(id)) {
    if (!marker) continue;
    next = next.replace(new RegExp(escapeRegExp(marker), 'gi'), id);
  }
  // Template may keep a static "CRT" run immediately before [Auto] → CRTCRT-000001.
  if (id.startsWith('CRT')) {
    next = next.replace(new RegExp(`CRT(?=${escapeRegExp(id)})`, 'gi'), '');
  }
  return next;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Soft-replace so Word-split runs (C</w:t>…P</w:t>…) still match. */
function softReplaceXml(xml, from, to) {
  if (!from) return String(xml || '');
  const pattern = new RegExp(
    String(from)
      .split('')
      .map((ch) => escapeRegExp(ch))
      .join('(?:<[^>]+>)*'),
    'gi'
  );
  return String(xml).replace(pattern, () => escapeXmlText(to));
}

function escapeXmlText(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function stampCertificateIdInDocxBuffer(buffer, certificateId) {
  const id = normalizeCertificateId(certificateId);
  if (!id || !buffer?.length) return buffer;
  const { xml } = await readDocxBuffer(buffer);
  let nextXml = xml;
  for (const marker of buildCertificateIdStampPatterns(id)) {
    nextXml = softReplaceXml(nextXml, marker, id);
  }
  if (id.startsWith('CRT')) {
    nextXml = softReplaceXml(nextXml, `CRT${id}`, id);
  }
  if (nextXml === xml) return buffer;
  return repackDocxDocumentXml(buffer, nextXml);
}

function isWordDocument(doc) {
  const ct = String(doc?.contentType || '').toLowerCase();
  const name = String(doc?.name || doc?.storageKey || '').toLowerCase();
  return (
    ct.includes('word') ||
    ct.includes('docx') ||
    ct.includes('msword') ||
    name.endsWith('.docx') ||
    name.endsWith('.doc')
  );
}

/**
 * After Certificate ID is bound (CRT-######), rewrite filled Word + body text
 * and persist a fresh PDF when the agreement is completed/active.
 */
export async function stampTrainingCertificateArtifacts(agreement, uploadedBy = null) {
  const certificateId = normalizeCertificateId(agreement?.certificateId);
  if (!certificateId || !agreement?._id) return agreement;

  if (agreement.bodyHtml) {
    agreement.bodyHtml = stampCertificateIdInText(agreement.bodyHtml, certificateId);
  }

  const documents = await AgreementDocument.find({
    agreementId: agreement._id,
    isDeleted: false,
  });

  for (const doc of documents) {
    let changed = false;
    if (doc.textContent) {
      const nextText = stampCertificateIdInText(doc.textContent, certificateId);
      if (nextText !== doc.textContent) {
        doc.textContent = nextText;
        changed = true;
      }
    }

    if (doc.storageKey && isWordDocument(doc)) {
      const full = path.join(agreementUploadRoot, doc.storageKey);
      if (fs.existsSync(full)) {
        const original = fs.readFileSync(full);
        const stamped = await stampCertificateIdInDocxBuffer(original, certificateId);
        if (stamped && stamped !== original) {
          fs.writeFileSync(full, stamped);
          doc.sizeBytes = stamped.length;
          changed = true;
        }
      }
    }

    if (changed) await doc.save();
  }

  if (typeof agreement.save === 'function') {
    await agreement.save();
  }

  if (['COMPLETED', 'ACTIVE'].includes(String(agreement.status || '').toUpperCase())) {
    try {
      await persistSignedAgreementPdf(agreement, uploadedBy);
    } catch {
      /* keep certification even if PDF rewrite fails */
    }
  }

  return agreement;
}
