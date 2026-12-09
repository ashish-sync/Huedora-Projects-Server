import path from 'path';
import fs from 'fs';
import { AgreementDocument } from './agreement.model.js';
import { parseDocxBufferBlocks, textToPdfBuffer } from '../templates/docxPlaceholders.js';
import { buildTemplatePdf } from '../templates/buildTemplatePdf.js';
import { shouldStampAgreementSignatureFooter } from '../templates/documentTypes.js';
import { uploadDir } from '../../config/paths.js';
import {
  stampCertificateIdInDocxBuffer,
  stampCertificateIdInText,
} from './stampTrainingCertificateId.js';
import { normalizeCertificateId } from '../proof/proofCertificateId.js';

export const agreementUploadRoot = uploadDir('agreements');

function isPdfDocument(doc) {
  const ct = String(doc?.contentType || '').toLowerCase();
  const name = String(doc?.name || doc?.storageKey || '').toLowerCase();
  return ct.includes('pdf') || name.endsWith('.pdf');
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

function partySigner(signers = [], side) {
  return (
    signers.find((s) => s.partySide === side) ||
    signers.find((s) => s.role === side) ||
    null
  );
}

function isDone(s) {
  return s?.status === 'SIGNED' || s?.status === 'ACKNOWLEDGED';
}

/**
 * Build the same PDF buffer staff and recipients see in document preview.
 */
export async function buildAgreementPdfBuffer(agreement, pdfOptions = {}) {
  const documents = await AgreementDocument.find({
    agreementId: agreement._id,
    isDeleted: false,
  });

  const certificateId = normalizeCertificateId(agreement.certificateId);
  const rawBody =
    String(agreement.bodyHtml || '').trim() ||
    String(
      documents.find((d) => d.isPrimary && d.textContent)?.textContent ||
        documents.find((d) => d.textContent)?.textContent ||
        ''
    ).trim();
  const bodyText = certificateId
    ? stampCertificateIdInText(rawBody, certificateId)
    : rawBody;

  const documentType = agreement.type || agreement.documentType || '';
  const options = {
    signingType: agreement.signingType === 'NON_SIGNING' ? 'NON_SIGNING' : 'SIGNING',
    showSignatures: shouldStampAgreementSignatureFooter(documentType),
    documentType,
    senderSample: 'Sender',
    ...pdfOptions,
  };
  if (!shouldStampAgreementSignatureFooter(documentType)) {
    options.showSignatures = false;
  }

  async function pdfFromDocxBuffer(docxBuf, fallbackText = '') {
    let bufferToUse = docxBuf;
    if (certificateId) {
      bufferToUse = await stampCertificateIdInDocxBuffer(docxBuf, certificateId);
    }
    const { plain, blocks } = await parseDocxBufferBlocks(bufferToUse);
    const { buffer } = await buildTemplatePdf({
      title: agreement.title,
      filledDocxBuffer: bufferToUse,
      filledText: plain || fallbackText || bodyText,
      blocks,
      pdfOptions: options,
      allowPdfKitFallback: true,
    });
    return buffer;
  }

  // Prefer filled Word (keeps tables + bold) when regenerating with signature footer.
  const filledDocx =
    documents.find((d) => isWordDocument(d) && /filled/i.test(String(d.name || d.storageKey || ''))) ||
    documents.find((d) => isWordDocument(d) && d.isPrimary) ||
    documents.find((d) => isWordDocument(d));

  if (filledDocx?.storageKey) {
    const full = path.join(agreementUploadRoot, filledDocx.storageKey);
    if (fs.existsSync(full)) {
      return pdfFromDocxBuffer(fs.readFileSync(full), bodyText);
    }
  }

  const hasLiveSignatures = Boolean(options.senderSignature || options.receiverSignature);

  if (bodyText && (hasLiveSignatures || agreement.documentSource !== 'UPLOAD')) {
    return textToPdfBuffer(agreement.title, bodyText, options);
  }

  const fileDoc =
    documents.find((d) => d.storageKey && d.isPrimary) ||
    documents.find((d) => d.storageKey && isPdfDocument(d)) ||
    documents.find((d) => d.storageKey);

  if (fileDoc?.storageKey) {
    const full = path.join(agreementUploadRoot, fileDoc.storageKey);
    if (fs.existsSync(full)) {
      if (isPdfDocument(fileDoc)) {
        return fs.readFileSync(full);
      }
      if (isWordDocument(fileDoc)) {
        return pdfFromDocxBuffer(fs.readFileSync(full));
      }
    }
  }

  return textToPdfBuffer(agreement.title, bodyText, options);
}

export function pdfOptionsFromAgreement(agreement) {
  const sender = partySigner(agreement.signers, 'SENDER');
  const receiver =
    partySigner(agreement.signers, 'RECEIVER') ||
    (agreement.signers || []).find((s) => s.role === 'SIGNER' || s.role === 'RECIPIENT');
  const documentType = agreement.type || agreement.documentType || '';
  return {
    signingType: agreement.signingType === 'NON_SIGNING' ? 'NON_SIGNING' : 'SIGNING',
    showSignatures: shouldStampAgreementSignatureFooter(documentType),
    documentType,
    senderSample: sender?.name || 'Sender',
    senderSignature: isDone(sender) ? sender : null,
    receiverSignature: isDone(receiver) ? receiver : null,
  };
}
