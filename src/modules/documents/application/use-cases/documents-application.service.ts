import { DocumentCollection, DocumentPersistencePort, DocumentRecord as Row } from '../ports/document-persistence.port';
import {
  RecordStoreContext,
  RecordStorePort,
  RecordFilter as Op,
} from '../../../../shared/application/ports/record-store.port';
import { createHash, randomUUID } from 'crypto';

import { AuditRecorderPort } from '../../../audit/application/ports/audit-recorder.port';
import { DocumentUploadPort, DocumentScannerPort } from '../ports/document.ports';
import { DOCUMENT_CATEGORIES, DOCUMENT_LINK_SECONDS, MAX_DOCUMENT_FILE_BYTES } from '../../domain/document.types';
import { classifyValidity, validityDate, validityWindow } from '../../domain/document-validity';

const fail = (message: string, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });
const json = (row: Row) => row;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mimeExt: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'text/plain': 'txt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};
const safeName = (name: string) =>
  name
    .normalize('NFKC')
    .replace(/[\\/\0-\x1f\x7f]/g, '_')
    .trim()
    .slice(0, 240) || 'document';
const currentDocumentStatuses = ['ACTIVE', 'ARCHIVED', 'EXPIRED', 'SCANNING', 'PENDING_VALIDATION'];
const fileSizeLimit = () => {
  const configured = Number(process.env.DOCUMENTS_MAX_FILE_BYTES);
  return Number.isSafeInteger(configured) && configured > 0
    ? Math.min(configured, MAX_DOCUMENT_FILE_BYTES) : MAX_DOCUMENT_FILE_BYTES;
};

export class DocumentsApplicationService {
  private enqueue?: (
    companyId: number,
    kind: 'SCAN' | 'DELETE',
    id: string,
    actorUserId: number,
  ) => Promise<void>;
  constructor(
    private readonly storage: DocumentUploadPort,
    private readonly scanner: DocumentScannerPort,
    private readonly audit: AuditRecorderPort,
    private readonly persistence: DocumentPersistencePort,
  ) {}
  setEnqueuer(
    enqueue: (
      companyId: number,
      kind: 'SCAN' | 'DELETE',
      id: string,
      actorUserId: number,
    ) => Promise<void>,
  ) {
    this.enqueue = enqueue;
  }
  private async tenant<T>(
    companyId: number,
    fn: (transaction: RecordStoreContext) => Promise<T>,
  ): Promise<T> {
    return this.persistence.collections.document.transaction(companyId, fn);
  }

  private async one(
    companyId: number,
    model: RecordStorePort<Row>,
    id: string,
    transaction?: RecordStoreContext,
    forUpdate = false,
  ) {
    const row = await model.findOne({
      where: { companyId, id },
      ...(transaction ? { transaction } : {}),
      forUpdate,
    });
    if (!row) throw fail('Documento não encontrado.', 404);
    return row;
  }
  private async usage(companyId: number, transaction: RecordStoreContext) {
    let row = await this.persistence.collections.documentStorageUsage.findOne({
      where: { companyId, key: 'usage' },
      transaction,
      forUpdate: true,
    });
    if (!row) {
      const now = new Date();
      row = await this.persistence.collections.documentStorageUsage.create(
        {
          id: randomUUID(),
          companyId,
          status: 'ACTIVE',
          runId: null,
          employeeId: null,
          key: 'usage',
          version: 1,
          data: {
            usedBytes: 0,
            reservedBytes: 0,
            quotaBytes: Number(process.env.DOCUMENTS_DEFAULT_QUOTA_BYTES || 107374182400),
          },
          createdAt: now,
          updatedAt: now,
        },
        { transaction },
      );
    }
    return row;
  }
  private async record(
    companyId: number,
    model: RecordStorePort<Row>,
    input: Partial<Row> & { id: string; status: string; key: string; data: Record<string, any> },
    transaction: RecordStoreContext,
  ) {
    const now = new Date();
    return model.create(
      {
        companyId,
        runId: null,
        employeeId: null,
        version: 1,
        ...input,
        createdAt: now,
        updatedAt: now,
      },
      { transaction },
    );
  }
  async createUpload(
    companyId: number,
    actor: number,
    input: {
      name: string;
      mimeType: string;
      sizeBytes: number;
      categoryCode?: string;
      confidentiality?: string;
      checksumSha256?: string;
      idempotencyKey: string;
      documentId?: string;
      expiresAt?: string | null;
      previousVersionId?: string;
    },
  ) {
    const name = safeName(input.name),
      mimeType = input.mimeType.toLowerCase(),
      size = Number(input.sizeBytes),
      max = fileSizeLimit(),
      expiresAt = validityDate(input.expiresAt);
    if (input.expiresAt != null && !expiresAt) throw fail('Data de validade inválida.');
    if (input.previousVersionId && !input.documentId) throw fail('A versão anterior requer um documento.');
    if (!mimeExt[mimeType]) throw fail('Tipo de ficheiro não permitido.');
    if (!Number.isSafeInteger(size) || size < 1 || size > max)
      throw fail(`O ficheiro deve ter entre 1 byte e ${max} bytes.`);
    if (input.checksumSha256 && !/^[a-f0-9]{64}$/i.test(input.checksumSha256))
      throw fail('SHA-256 inválido.');
    const partSizeBytes = Number(process.env.DOCUMENTS_MULTIPART_PART_BYTES || 8388608);
    const fingerprint = {
      name,
      mimeType,
      size,
      categoryCode: input.categoryCode || null,
      confidentiality: input.confidentiality || 'RESTRICTED',
      checksumSha256: input.checksumSha256 || null,
      ...(input.expiresAt !== undefined ? { expiresAt } : {}),
      ...(input.previousVersionId ? { previousVersionId: input.previousVersionId } : {}),
    };
    const requestHash = digest(input.documentId ? { ...fingerprint, documentId: input.documentId } : fingerprint);
    const existing = await this.tenant(companyId, async (tx) =>
      this.persistence.collections.documentUploadSession.findOne({
        where: { companyId, key: `idem:${input.idempotencyKey}` },
        transaction: tx,
      }),
    );
    if (existing) {
      if (existing.data.actorUserId !== actor) throw fail('Sessão de carregamento pertence a outro utilizador.', 403);
      if (existing.data.requestHash !== requestHash)
        throw fail('A chave de idempotência já foi utilizada com dados diferentes.', 409);
      const { documentId, versionId, mode, expiresAt, parts } = existing.data;
      if (existing.status !== 'UPLOADING' || Date.parse(expiresAt) <= Date.now())
        throw fail('Sessão de carregamento concluída ou expirada.', 409);
      return { documentId, versionId, mode, expiresAt, parts, partSizeBytes: existing.data.partSizeBytes ?? partSizeBytes,
        sessionId: existing.id, idempotent: true };
    }
    const id = randomUUID(),
      documentId = input.documentId || randomUUID(),
      versionId = randomUUID(),
      now = new Date();
    await this.tenant(companyId, async (tx) => {
      const category = input.categoryCode
        ? await this.persistence.collections.documentCategory.findOne({
            where: { companyId, key: input.categoryCode, status: 'ACTIVE' },
            transaction: tx,
          })
        : null;
      if (input.categoryCode && !category)
        throw fail('Categoria documental inexistente ou inactiva.', 404);
      const policy = await this.persistence.collections.documentPolicy.findOne({
        where: { companyId, key: 'policy' }, transaction: tx,
      });
      if (policy?.data.maxFileBytes && size > Number(policy.data.maxFileBytes))
        throw fail('O ficheiro excede o limite definido pela empresa.', 413);
      const prior = input.documentId
        ? await this.persistence.collections.document.findOne({
            where: { companyId, id: documentId },
            transaction: tx,
            forUpdate: true,
          })
        : null;
      if (input.documentId && (!prior || !['ACTIVE', 'EXPIRED'].includes(prior.status) || !prior.data.currentVersionId))
        throw fail('Documento inexistente ou indisponível para nova versão.', 404);
      if (input.previousVersionId && input.previousVersionId !== prior?.data.currentVersionId)
        throw fail('A versão indicada já não é a versão actual.', 409);
      if (prior?.data.pendingVersionId && prior.data.pendingVersionId !== prior.data.currentVersionId)
        throw fail('Já existe uma versão em processamento.', 409);
      if (prior?.data.expiresAt) {
        const current = await this.one(companyId, this.persistence.collections.documentVersion,
          prior.data.currentVersionId, tx, true);
        if (current.data.expiresAt === undefined)
          await this.persistence.update(current, { data: { ...current.data, expiresAt: validityDate(prior.data.expiresAt) } },
            { transaction: tx });
      }
      const usage = await this.usage(companyId, tx);
      const u = usage.data;
      if (Number(u.usedBytes || 0) + Number(u.reservedBytes || 0) + size > Number(u.quotaBytes))
        throw fail('Quota de armazenamento excedida.', 413);
      await this.persistence.update(
        usage,
        { data: { ...u, reservedBytes: Number(u.reservedBytes || 0) + size }, updatedAt: now },
        { transaction: tx },
      );
      const latest = prior ? await this.persistence.collections.documentVersion.findOne({
        where: { companyId, runId: documentId }, order: [['version', 'DESC']], transaction: tx,
      }) : null;
      const versionNumber = Math.max(prior?.version ?? 0, latest?.version ?? 0) + 1;
      const metadata = {
        name,
        mimeType,
        sizeBytes: size,
        categoryCode: input.categoryCode || prior?.data.categoryCode || null,
        confidentiality: prior?.data.confidentiality || input.confidentiality || category?.data.confidentiality ||
          policy?.data.defaultConfidentiality || 'RESTRICTED',
        ...(Number(policy?.data.defaultRetentionDays) > 0 ? {
          retentionUntil: new Date(+now + Number(policy?.data.defaultRetentionDays) * 86400000).toISOString(),
        } : {}),
        createdBy: actor,
        pendingVersionId: versionId,
        checksumSha256: input.checksumSha256 || null,
      };
      const doc =
        prior ||
        (await this.record(
          companyId,
          this.persistence.collections.document,
          {
            id: documentId,
            status: 'PENDING_UPLOAD',
            key: `document:${documentId}`,
            version: versionNumber,
            data: metadata,
          },
          tx,
        ));
      if (prior)
        await this.persistence.update(
          doc,
          { data: { ...prior.data, pendingVersionId: versionId }, version: versionNumber, updatedAt: now },
          { transaction: tx },
        );
      await this.record(
        companyId,
        this.persistence.collections.documentVersion,
        {
          id: versionId,
          status: 'PENDING_UPLOAD',
          runId: documentId,
          key: `version:${documentId}:${versionNumber}`,
          version: versionNumber,
          data: {
            documentId,
            version: versionNumber,
            name,
            mimeType,
            sizeBytes: size,
            createdBy: actor,
            checksumSha256: input.checksumSha256 || null,
            expiresAt,
            previousVersionId: prior?.data.currentVersionId ?? null,
          },
        },
        tx,
      );
      return { doc, metadata };
    });
    try {
      const allocation = await this.storage.createUpload({
        companyId,
        documentId,
        versionId,
        uploadId: id,
        fileName: name,
        sizeBytes: size,
        mimeType,
        partSizeBytes,
        immutable: true,
      });
      const data = {
        ...allocation,
        partSizeBytes,
        documentId,
        versionId,
        requestHash,
        expectedSizeBytes: size,
        actorUserId: actor,
        mimeType,
        name,
        checksumSha256: input.checksumSha256 || null,
        createdAt: now.toISOString(),
      };
      const session = await this.tenant(companyId, (tx) =>
        this.record(
          companyId,
          this.persistence.collections.documentUploadSession,
          {
            id,
            status: 'UPLOADING',
            key: `idem:${input.idempotencyKey}`,
            data: {
              ...data,
              storageKey: allocation.storageKey,
              multipartUploadId: allocation.multipartUploadId || null,
            },
          },
          tx,
        ),
      );
      await this.audit.record({
        companyId,
        actorUserId: actor,
        action: 'DOCUMENT_UPLOAD_STARTED',
        entityType: 'DOCUMENT',
        entityId: documentId,
        after: { name, mimeType, sizeBytes: size },
      });
      return {
        sessionId: id,
        documentId,
        versionId,
        mode: allocation.mode,
        expiresAt: allocation.expiresAt,
        parts: allocation.parts,
        partSizeBytes,
      };
    } catch (error) {
      await this.tenant(companyId, async (tx) => {
        const usage = await this.usage(companyId, tx);
        await this.persistence.update(
          usage,
          {
            data: {
              ...usage.data,
              reservedBytes: Math.max(0, Number(usage.data.reservedBytes || 0) - size),
            },
          },
          { transaction: tx },
        );
        await this.one(companyId, this.persistence.collections.document, documentId, tx).then((r) =>
          this.persistence.update(r, { status: r.data.currentVersionId ? 'ACTIVE' : 'UPLOAD_FAILED',
            data: { ...r.data, pendingVersionId: null } }, { transaction: tx }),
        );
        const version = await this.one(companyId, this.persistence.collections.documentVersion, versionId, tx);
        await this.persistence.update(version, { status: 'UPLOAD_FAILED' }, { transaction: tx });
      });
      throw error;
    }
  }
  async createBatch(
    companyId: number,
    actor: number,
    input: {
      idempotencyKey: string;
      files: Array<{
        name: string;
        mimeType: string;
        sizeBytes: number;
        categoryCode?: string;
        confidentiality?: string;
        checksumSha256?: string;
        expiresAt?: string | null;
      }>;
    },
  ) {
    if (input.files.length < 1 || input.files.length > 100)
      throw fail('Um lote deve conter entre 1 e 100 ficheiros.');
    const requestHash = digest(input.files);
    const existing = await this.tenant(companyId, (tx) =>
      this.persistence.collections.documentBatch.findOne({
        where: { companyId, key: `idem:${input.idempotencyKey}` },
        transaction: tx,
      }),
    );
    if (existing) {
      if (existing.data.requestHash !== requestHash)
        throw fail('Chave de idempotência do lote reutilizada com outro conteúdo.', 409);
      return this.batchProgress(companyId, existing.id);
    }
    const batchId = randomUUID();
    await this.tenant(companyId, (tx) =>
      this.record(
        companyId,
        this.persistence.collections.documentBatch,
        {
          id: batchId,
          status: 'UPLOADING',
          key: `idem:${input.idempotencyKey}`,
          data: {
            createdBy: actor,
            total: input.files.length,
            requestHash,
            createdAt: new Date().toISOString(),
          },
        },
        tx,
      ),
    );
    const created: any[] = [];
    for (let index = 0; index < input.files.length; index++) {
      const file = input.files[index];
      try {
        const upload = await this.createUpload(companyId, actor, {
          ...file,
          idempotencyKey: `${input.idempotencyKey}:${index + 1}`,
        });
        created.push({ index, ...upload, status: 'UPLOADING' });
        await this.tenant(companyId, (tx) =>
          this.record(
            companyId,
            this.persistence.collections.documentBatchItem,
            {
              id: randomUUID(),
              status: 'UPLOADING',
              runId: batchId,
              key: `item:${batchId}:${index + 1}`,
              data: {
                index: index + 1,
                documentId: upload.documentId,
                sessionId: upload.sessionId,
                name: file.name,
              },
            },
            tx,
          ),
        );
      } catch (error) {
        created.push({
          index: index + 1,
          status: 'FAILED',
          error: error instanceof Error ? error.message : 'Falha ao iniciar upload.',
        });
        await this.tenant(companyId, (tx) =>
          this.record(
            companyId,
            this.persistence.collections.documentBatchItem,
            {
              id: randomUUID(),
              status: 'FAILED',
              runId: batchId,
              key: `item:${batchId}:${index + 1}`,
              data: created[created.length - 1],
            },
            tx,
          ),
        );
      }
    }
    const failed = created.filter((item) => item.status === 'FAILED').length;
    await this.tenant(companyId, async (tx) => {
      const row = await this.one(
        companyId,
        this.persistence.collections.documentBatch,
        batchId,
        tx,
      );
      await this.persistence.update(
        row,
        {
          status: failed === created.length ? 'FAILED' : failed ? 'PARTIAL' : 'UPLOADING',
          data: { ...row.data, failed, startedAt: new Date().toISOString() },
        },
        { transaction: tx },
      );
    });
    return this.batchProgress(companyId, batchId);
  }
  async batchProgress(companyId: number, batchId: string) {
    const batch = await this.tenant(companyId, (tx) =>
      this.one(companyId, this.persistence.collections.documentBatch, batchId, tx),
    );
    const items = await this.tenant(companyId, (tx) =>
      this.persistence.collections.documentBatchItem.findAll({
        where: { companyId, runId: batchId },
        order: [['createdAt', 'ASC']],
        transaction: tx,
      }),
    );
    const current = await Promise.all(
      items.map(async (item) => {
        const itemData = item.data;
        if (!itemData.sessionId) return this.present(item);
        const session = await this.tenant(companyId, (tx) =>
          this.persistence.collections.documentUploadSession.findOne({
            where: { companyId, id: itemData.sessionId },
            transaction: tx,
          }),
        );
        return {
          ...this.present(item),
          status: session?.status || item.status,
          documentStatus: session?.status === 'COMPLETED' ? 'SCANNING' : session?.status,
        };
      }),
    );
    return {
      ...this.present(batch),
      items: current,
      total: items.length,
      completed: current.filter((row) =>
        ['COMPLETED', 'ACTIVE', 'PENDING_VALIDATION'].includes(row.status),
      ).length,
      failed: current.filter((row) => row.status === 'FAILED' || row.status === 'QUARANTINED')
        .length,
    };
  }
  async completeUpload(
    companyId: number,
    actor: number,
    sessionId: string,
    parts: Array<{ partNumber: number; etag: string }>,
  ) {
    const session = await this.tenant(companyId, (tx) =>
      this.one(companyId, this.persistence.collections.documentUploadSession, sessionId, tx),
    );
    const s = session.data;
    if (s.actorUserId !== actor)
      throw fail('Sessão de carregamento pertence a outro utilizador.', 403);
    if (session.status !== 'UPLOADING') throw fail('Sessão não está em carregamento.', 409);
    const head = await this.storage.completeUpload(
      s.storageKey,
      s.multipartUploadId || undefined,
      parts,
    );
    if (head.sizeBytes < 1 || head.sizeBytes > MAX_DOCUMENT_FILE_BYTES || head.sizeBytes !== Number(s.expectedSizeBytes)) {
      await this.quarantineUpload(companyId, session, 'SIZE_MISMATCH');
      throw fail('O tamanho carregado não corresponde ao declarado.', 422);
    }
    await this.tenant(companyId, async (tx) => {
      await this.persistence.update(
        session,
        {
          status: 'SCANNING',
          data: { ...s, completedAt: new Date().toISOString(), etag: head.etag },
        },
        { transaction: tx },
      );
      await this.one(companyId, this.persistence.collections.document, s.documentId, tx).then((r) =>
        this.persistence.update(r, { status: 'SCANNING' }, { transaction: tx }),
      );
    });
    if (this.enqueue) await this.enqueue(companyId, 'SCAN', sessionId, actor);
    else await this.processUpload(companyId, sessionId);
    return {
      sessionId,
      documentId: s.documentId,
      status: 'SCANNING',
      message: 'Ficheiro recebido para validação de segurança.',
    };
  }
  async processUpload(companyId: number, sessionId: string) {
    const session = await this.tenant(companyId, (tx) =>
      this.one(companyId, this.persistence.collections.documentUploadSession, sessionId, tx),
    );
    const s = session.data;
    if (!['SCANNING', 'PROCESSING'].includes(session.status)) return { status: session.status };
    const bytes = await this.storage.readObject(s.storageKey),
      sha = createHash('sha256').update(bytes).digest('hex'),
      magic = this.detectMime(bytes),
      scan = await this.scanner.scan(bytes);
    if (
      bytes.length < 1 || bytes.length > MAX_DOCUMENT_FILE_BYTES || bytes.length !== Number(s.expectedSizeBytes) ||
      magic !== s.mimeType ||
      scan !== 'CLEAN' ||
      (s.checksumSha256 && s.checksumSha256 !== sha)
    ) {
      const reason =
        scan === 'INFECTED'
          ? 'MALWARE_DETECTED'
          : scan === 'UNAVAILABLE'
            ? 'SCANNER_UNAVAILABLE'
            : magic !== s.mimeType
              ? 'MIME_MISMATCH'
              : bytes.length !== Number(s.expectedSizeBytes)
                ? 'SIZE_MISMATCH'
                : 'CHECKSUM_MISMATCH';
      await this.quarantineUpload(companyId, session, reason, sha);
      return { status: 'QUARANTINED', reason };
    }
    const version = await this.tenant(companyId, (tx) =>
      this.one(companyId, this.persistence.collections.documentVersion, s.versionId, tx),
    );
    const stableKey = `${companyId}/documents/${s.documentId}/versions/${version.id}/original.${mimeExt[s.mimeType]}`;
    await this.storage.promoteObject(s.storageKey, stableKey, { bytes, mimeType: s.mimeType });
    const policy = await this.tenant(
      companyId,
      async (tx) =>
        (
          await this.persistence.collections.documentPolicy.findOne({
            where: { companyId, key: 'policy' },
            transaction: tx,
          })
        )?.data || {},
    );
    const status = policy.requireValidation === false ? 'ACTIVE' : 'PENDING_VALIDATION';
    await this.tenant(companyId, async (tx) => {
      const lockedSession = await this.one(companyId, this.persistence.collections.documentUploadSession, sessionId, tx, true);
      if (!['SCANNING', 'PROCESSING'].includes(lockedSession.status)) return;
      const doc = await this.one(companyId, this.persistence.collections.document, s.documentId, tx, true);
      const currentVersion = await this.one(companyId, this.persistence.collections.documentVersion, version.id, tx, true);
      await this.persistence.update(
        currentVersion,
        {
          status,
          data: {
            ...currentVersion.data,
            storageKey: stableKey,
            sha256: sha,
            scannedAt: new Date().toISOString(),
            scanner: 'clamav',
            mimeDetected: magic,
          },
        },
        { transaction: tx },
      );
      await this.persistence.update(
        doc,
        {
          status,
          data: {
            ...doc.data,
            ...(status === 'ACTIVE'
              ? { ...this.currentVersionMetadata(currentVersion, sha), pendingVersionId: null }
              : { pendingVersionId: version.id }),
          },
        },
        { transaction: tx },
      );
      await this.persistence.update(
        session,
        {
          status: 'COMPLETED',
          data: { ...s, storageKey: stableKey, sha256: sha, finishedAt: new Date().toISOString() },
        },
        { transaction: tx },
      );
      const usage = await this.usage(companyId, tx);
      await this.persistence.update(
        usage,
        {
          data: {
            ...usage.data,
            reservedBytes: Math.max(
              0,
              Number(usage.data.reservedBytes || 0) - Number(s.expectedSizeBytes),
            ),
            usedBytes: Number(usage.data.usedBytes || 0) + Number(s.expectedSizeBytes),
          },
        },
        { transaction: tx },
      );
    });
    await this.audit.record({
      companyId,
      actorUserId: s.actorUserId,
      action: 'DOCUMENT_UPLOAD_SCANNED',
      entityType: 'DOCUMENT',
      entityId: s.documentId,
      after: { status, sha256: sha },
    });
    return { status, documentId: s.documentId, versionId: s.versionId, sha256: sha };
  }
  private detectMime(bytes: Buffer) {
    if (bytes.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
    if (
      bytes.length > 8 &&
      bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      return 'image/png';
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
    if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP')
      return 'image/webp';
    if (bytes.subarray(0, 2).toString() === 'PK') {
      const zip = bytes.toString('latin1');
      if (zip.includes('word/'))
        return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      if (zip.includes('xl/'))
        return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    }
    if (!bytes.includes(0)) return 'text/plain';
    return 'unknown';
  }
  private async quarantineUpload(companyId: number, session: Row, reason: string, sha?: string) {
    const s = session.data;
    await this.tenant(companyId, async (tx) => {
      await this.persistence.update(
        session,
        {
          status: 'QUARANTINED',
          data: {
            ...s,
            quarantineReason: reason,
            sha256: sha,
            quarantinedAt: new Date().toISOString(),
          },
        },
        { transaction: tx },
      );
      const doc = await this.one(
        companyId,
        this.persistence.collections.document,
        s.documentId,
        tx,
      );
      await this.persistence.update(
        doc,
        { status: doc.data.currentVersionId ? 'ACTIVE' : 'QUARANTINED',
          data: { ...doc.data, quarantineReason: reason, pendingVersionId: null } },
        { transaction: tx },
      );
      const version = await this.one(
        companyId,
        this.persistence.collections.documentVersion,
        s.versionId,
        tx,
      );
      await this.persistence.update(
        version,
        {
          status: 'QUARANTINED',
          data: { ...version.data, quarantineReason: reason, sha256: sha || null },
        },
        { transaction: tx },
      );
      const usage = await this.usage(companyId, tx);
      await this.persistence.update(
        usage,
        {
          data: {
            ...usage.data,
            reservedBytes: Math.max(
              0,
              Number(usage.data.reservedBytes || 0) - Number(s.expectedSizeBytes),
            ),
            usedBytes: Number(usage.data.usedBytes || 0) + Number(s.expectedSizeBytes),
          },
        },
        { transaction: tx },
      );
    });
    await this.audit.record({
      companyId,
      actorUserId: s.actorUserId,
      action: 'DOCUMENT_QUARANTINED',
      entityType: 'DOCUMENT',
      entityId: s.documentId,
      after: { reason },
    });
  }
  async abortUpload(companyId: number, actor: number, id: string) {
    const session = await this.tenant(companyId, (tx) =>
      this.one(companyId, this.persistence.collections.documentUploadSession, id, tx),
    );
    if (session.data.actorUserId !== actor) throw fail('Sessão pertence a outro utilizador.', 403);
    if (session.status !== 'UPLOADING')
      throw fail('Só é possível cancelar uma sessão em carregamento.', 409);
    await this.storage.abortUpload(
      session.data.storageKey,
      session.data.multipartUploadId || undefined,
    );
    await this.tenant(companyId, async (tx) => {
      await this.persistence.update(session, { status: 'ABORTED' }, { transaction: tx });
      const doc = await this.one(
        companyId,
        this.persistence.collections.document,
        session.data.documentId,
        tx,
      );
      await this.persistence.update(doc, { status: doc.data.currentVersionId ? 'ACTIVE' : 'DELETED',
        data: { ...doc.data, pendingVersionId: null } }, { transaction: tx });
      const version = await this.one(companyId, this.persistence.collections.documentVersion, session.data.versionId, tx);
      await this.persistence.update(version, { status: 'ABORTED' }, { transaction: tx });
      const usage = await this.usage(companyId, tx);
      await this.persistence.update(
        usage,
        {
          data: {
            ...usage.data,
            reservedBytes: Math.max(
              0,
              Number(usage.data.reservedBytes || 0) - Number(session.data.expectedSizeBytes),
            ),
          },
        },
        { transaction: tx },
      );
    });
    return { sessionId: id, status: 'ABORTED' };
  }
  async list(
    companyId: number,
    filter: {
      status?: string;
      scope?: 'EMPLOYEE' | 'COMPANY';
      expiring?: 'true';
      validity?: 'EXPIRED' | 'EXPIRING';
      employeeId?: string;
      categoryCode?: string;
      search?: string;
      page: number;
      limit: number;
    },
  ) {
    const rows = await this.tenant(companyId, async (tx) => {
      const scope = filter.scope ? await this.persistence.collections.documentCategory.findAll({
        where: { companyId, 'data.scope': filter.scope, ...(filter.categoryCode ? { key: filter.categoryCode } : {}) }, transaction: tx,
      }) : null;
      if (scope && !scope.length) return [];
      const associations = filter.employeeId ? await this.persistence.collections.documentAssociation.findAll({
        where: { companyId, employeeId: filter.employeeId, status: 'ACTIVE' }, transaction: tx,
      }) : [];
      const documentIds = associations.flatMap(association => association.runId ? [association.runId] : []);
      const window = validityWindow(await this.persistence.expirationWindows(companyId, tx));
      const validity = filter.validity ?? (filter.expiring ? 'EXPIRING' : undefined);
      const matchingStatuses = filter.status
        ? currentDocumentStatuses.filter(status => status === filter.status) : currentDocumentStatuses;
      if (validity && !matchingStatuses.length) return [];
      const results = await this.persistence.collections.document.findAll({
        where: {
          companyId,
          ...(validity ? { status: { [Op.in]: matchingStatuses } } : filter.status ? { status: filter.status } : {}),
          ...(filter.employeeId ? {
            [Op.or]: [{ employeeId: filter.employeeId }, { id: { [Op.in]: documentIds } }],
          } : {}),
          ...(filter.categoryCode ? { 'data.categoryCode': filter.categoryCode } :
            scope ? { 'data.categoryCode': { [Op.in]: scope.map(category => category.key) } } : {}),
          ...(filter.search ? { 'data.name': { [Op.like]: '%' + filter.search + '%' } } : {}),
          ...(validity ? { 'data.currentVersionId': { [Op.like]: '________-____-____-____-____________' } } : {}),
          ...(validity === 'EXPIRING' ? { 'data.expiresAt': { [Op.gte]: window.today, [Op.lt]: window.before } } :
            validity === 'EXPIRED' ? { 'data.expiresAt': { [Op.gte]: '0001-01-01', [Op.lt]: window.today } } : {}),
        },
        order: [['updatedAt', 'DESC']],
        limit: filter.limit,
        offset: (filter.page - 1) * filter.limit,
        transaction: tx,
      });
      return results.map(row => this.present(row, window));
    });
    return rows;
  }
  async identificationAlerts(companyId: number, filter: { page: number; limit: number; validity?: 'EXPIRED' | 'EXPIRING' }) {
    return this.tenant(companyId, async tx => {
      const window = validityWindow(await this.persistence.expirationWindows(companyId, tx));
      const offset = (filter.page - 1) * filter.limit;
      const items = [];
      let after: string | undefined;
      let matched = 0;
      while (items.length < filter.limit) {
        const profiles = await this.persistence.identificationValidityBatch(companyId, tx, after);
        if (!profiles.length) break;
        for (const profile of profiles) {
          for (const entry of profile.entries) {
            const status = classifyValidity(entry.expiresOn, window);
            if (status.validity !== 'EXPIRED' && status.validity !== 'EXPIRING') continue;
            if (filter.validity && filter.validity !== status.validity) continue;
            if (matched++ >= offset && items.length < filter.limit)
              items.push({ employeeId: profile.employeeId, type: entry.type, ...status });
          }
        }
        after = profiles[profiles.length - 1].employeeId;
      }
      return { today: window.today, windowDays: window.windowDays, through: window.through, items };
    });
  }
  async get(companyId: number, id: string) {
    return this.tenant(companyId, async (tx) => {
      const row = await this.one(companyId, this.persistence.collections.document, id, tx);
      return this.present(row, validityWindow(await this.persistence.expirationWindows(companyId, tx)));
    });
  }
  private present(row: Row, window?: ReturnType<typeof validityWindow>) {
    const r = json(row);
    const { storageKey: _storageKey, multipartUploadId: _uploadId, parts: _parts, requestHash: _hash, ...data } = r.data;
    return {
      id: r.id,
      companyId: r.companyId,
      status: r.status,
      ...data,
      ...(window ? classifyValidity(r.data.currentVersionId && currentDocumentStatuses.includes(r.status)
        ? r.data.expiresAt : null, window) : {}),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }
  private currentVersionMetadata(version: Row, checksumSha256 = version.data.sha256 ?? null) {
    return { currentVersionId: version.id, name: version.data.name, mimeType: version.data.mimeType,
      sizeBytes: version.data.sizeBytes, expiresAt: version.data.expiresAt ?? null, checksumSha256 };
  }
  async updateMetadata(
    companyId: number,
    actor: number,
    id: string,
    patch: Record<string, unknown>,
  ) {
    const row = await this.tenant(companyId, async (tx) => {
    const row = await this.one(companyId, this.persistence.collections.document, id, tx, true);
    if (['DELETED', 'PENDING_DELETION'].includes(row.status))
      throw fail('Documento indisponível para alteração.', 409);
    const allowed = [
      'name',
      'categoryCode',
      'confidentiality',
      'tags',
      'expiresAt',
      'retentionUntil',
      'description',
    ];
    const data = { ...row.data };
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.includes(key)) throw fail(`Campo não editável: ${key}`);
      if (key === 'name' && typeof value === 'string') data.name = safeName(value);
      else if (key === 'expiresAt') {
        const expiresAt = validityDate(value);
        if (value !== null && !expiresAt) throw fail('Data de validade inválida.');
        data.expiresAt = expiresAt;
        const versionId = row.data.currentVersionId || row.data.pendingVersionId;
        if (versionId) {
          const version = await this.one(companyId, this.persistence.collections.documentVersion, versionId, tx, true);
          await this.persistence.update(version, { data: { ...version.data, expiresAt } }, { transaction: tx });
        }
      } else data[key] = value;
    }
    if (row.data.retentionUntil && Date.parse(row.data.retentionUntil) > Date.now() &&
      (!data.retentionUntil || Date.parse(data.retentionUntil) < Date.parse(row.data.retentionUntil)))
      throw fail('O prazo de retenção activo não pode ser reduzido.', 409);
    if (data.categoryCode && !await this.persistence.collections.documentCategory.findOne({
      where: { companyId, key: data.categoryCode, status: 'ACTIVE' }, transaction: tx,
    })) throw fail('Categoria documental inexistente ou inactiva.', 404);
    await this.persistence.update(row, { data, updatedAt: new Date() }, { transaction: tx });
    return row;
    });
    await this.audit.record({
      companyId,
      actorUserId: actor,
      action: 'DOCUMENT_METADATA_UPDATED',
      entityType: 'DOCUMENT',
      entityId: id,
      after: patch,
    });
    return this.present(row);
  }
  async versions(companyId: number, id: string) {
    return this.tenant(companyId, async tx => {
      const doc = await this.one(companyId, this.persistence.collections.document, id, tx);
      const rows = await this.persistence.collections.documentVersion.findAll({
        where: { companyId, runId: id },
        order: [['version', 'DESC']],
        transaction: tx,
      });
      return rows.map(row => ({ ...this.present(row), current: row.id === doc.data.currentVersionId }));
    });
  }
  async download(
    companyId: number,
    actor: number,
    id: string,
    purpose: 'DOWNLOAD' | 'PREVIEW' = 'DOWNLOAD',
    versionId?: string,
  ) {
    const file = await this.tenant(companyId, async tx => {
      const doc = await this.one(companyId, this.persistence.collections.document, id, tx);
      if (!currentDocumentStatuses.includes(doc.status) || !doc.data.currentVersionId)
        throw fail('Documento ainda não está disponível para acesso.', 409);
      const selected = await this.persistence.collections.documentVersion.findOne({
        where: { companyId, id: versionId ?? doc.data.currentVersionId, runId: id }, transaction: tx,
      });
      if (!selected || selected.status !== 'ACTIVE') throw fail('Versão indisponível.', 404);
      const key = selected.data.storageKey;
      if (typeof key !== 'string' || ![`${companyId}/documents/${id}/`, `tenants/${companyId}/documents/${id}/`]
        .some(prefix => key.startsWith(prefix)))
        throw fail('Referência de armazenamento inválida.', 500);
      await this.record(
        companyId,
        this.persistence.collections.documentAccessLog,
        {
          id: randomUUID(),
          status: purpose,
          runId: id,
          employeeId: null,
          key: `access:${id}:${randomUUID()}`,
          data: {
            actorUserId: actor,
            purpose,
            versionId: selected.id,
            at: new Date().toISOString(),
          },
        },
        tx,
      );
      return { key, mimeType: selected.data.mimeType,
        name: selected.id === doc.data.currentVersionId ? doc.data.name ?? selected.data.name : selected.data.name };
    });
    const url = await this.storage.downloadUrl(file.key, DOCUMENT_LINK_SECONDS);
    return { url, expiresInSeconds: DOCUMENT_LINK_SECONDS, name: file.name, mimeType: file.mimeType };
  }
  async archive(companyId: number, actor: number, id: string, restore = false) {
    const doc = await this.tenant(companyId, async tx => {
    const doc = await this.one(companyId, this.persistence.collections.document, id, tx, true);
    if (doc.data.pendingVersionId && doc.data.pendingVersionId !== doc.data.currentVersionId)
      throw fail('Existe uma versão em processamento.', 409);
    if (restore && doc.status !== 'ARCHIVED')
      throw fail('Só documentos arquivados podem ser restaurados.', 409);
    if (!restore && doc.status !== 'ACTIVE')
      throw fail('Só documentos activos podem ser arquivados.', 409);
    const status = restore ? 'ACTIVE' : 'ARCHIVED';
    await this.persistence.update(doc, {
      status,
      data: {
        ...doc.data,
        [restore ? 'restoredAt' : 'archivedAt']: new Date().toISOString(),
        updatedBy: actor,
      },
    }, { transaction: tx });
    return doc;
    });
    await this.audit.record({
      companyId,
      actorUserId: actor,
      action: restore ? 'DOCUMENT_RESTORED' : 'DOCUMENT_ARCHIVED',
      entityType: 'DOCUMENT',
      entityId: id,
    });
    return this.present(doc);
  }
  async submitValidation(companyId: number, actor: number, id: string, notes?: string) {
    const validation = await this.tenant(companyId, async tx => {
    const doc = await this.one(companyId, this.persistence.collections.document, id, tx);
    if (doc.status !== 'PENDING_VALIDATION') throw fail('Documento não aguarda validação.', 409);
    const existing = await this.persistence.collections.documentValidation.findOne({
      where: { companyId, runId: id, status: 'PENDING' }, transaction: tx,
    });
    if (existing) return existing;
      return this.record(
        companyId,
        this.persistence.collections.documentValidation,
        {
          id: randomUUID(),
          status: 'PENDING',
          runId: id,
          key: `validation:${id}:${randomUUID()}`,
          data: { submittedBy: actor, notes: notes || null, submittedAt: new Date().toISOString() },
        },
        tx,
      );
    });
    await this.audit.record({
      companyId,
      actorUserId: actor,
      action: 'DOCUMENT_VALIDATION_SUBMITTED',
      entityType: 'DOCUMENT',
      entityId: id,
    });
    return json(validation);
  }
  async decideValidation(
    companyId: number,
    actor: number,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    reason?: string,
  ) {
    const doc = await this.tenant(companyId, async tx => {
    const doc = await this.one(companyId, this.persistence.collections.document, id, tx, true);
    if (doc.status !== 'PENDING_VALIDATION') throw fail('Documento não aguarda validação.', 409);
    const pending = await this.persistence.collections.documentValidation.findOne({
        where: { companyId, runId: id, status: 'PENDING' },
        order: [['createdAt', 'DESC']],
        transaction: tx,
      });
    if (!pending) throw fail('Pedido de validação inexistente.', 404);
    if (pending.data.submittedBy === actor)
      throw fail('Quem submeteu não pode aprovar o próprio documento.', 403);
    const status = decision === 'APPROVED' ? 'ACTIVE' : 'REJECTED';
      await this.persistence.update(
        pending,
        {
          status: decision,
          data: {
            ...pending.data,
            decidedBy: actor,
            reason: reason || null,
            decidedAt: new Date().toISOString(),
          },
        },
        { transaction: tx },
      );
      const version = await this.one(
        companyId,
        this.persistence.collections.documentVersion,
        doc.data.pendingVersionId || doc.data.currentVersionId,
        tx,
      );
      if (version.data.createdBy === actor) throw fail('A versão exige revisão independente.', 403);
      await this.persistence.update(
        doc,
        {
          status: decision === 'REJECTED' && doc.data.currentVersionId ? 'ACTIVE' : status,
          data: {
            ...doc.data,
            validationStatus: decision,
            ...(decision === 'APPROVED' ? this.currentVersionMetadata(version) : {}),
            pendingVersionId: null,
          },
        },
        { transaction: tx },
      );
      await this.persistence.update(
        version,
        { status, data: { ...version.data, validationStatus: decision } },
        { transaction: tx },
      );
      return doc;
    });
    await this.audit.record({
      companyId,
      actorUserId: actor,
      action: `DOCUMENT_VALIDATION_${decision}`,
      entityType: 'DOCUMENT',
      entityId: id,
      after: { reason },
    });
    return this.present(doc);
  }
  async associate(
    companyId: number,
    actor: number,
    id: string,
    input: { entityType: string; entityId: string; relationship?: string },
  ) {
    const allowed = [
      'EMPLOYEE',
      'CONTRACT',
      'LEAVE_REQUEST',
      'ATTENDANCE',
      'LOAN',
      'PAYROLL_RUN',
      'PAYSLIP',
      'COMPANY',
    ];
    if (!allowed.includes(input.entityType)) throw fail('Tipo de entidade não suportado.');
    await this.get(companyId, id);
    const assoc = await this.tenant(companyId, (tx) =>
      this.record(
        companyId,
        this.persistence.collections.documentAssociation,
        {
          id: randomUUID(),
          status: 'ACTIVE',
          runId: id,
          employeeId: input.entityType === 'EMPLOYEE' ? input.entityId : null,
          key: `association:${id}:${input.entityType}:${input.entityId}`,
          data: { documentId: id, ...input, createdBy: actor },
        },
        tx,
      ),
    );
    return json(assoc);
  }
  async associations(companyId: number, id: string) {
    await this.get(companyId, id);
    return this.tenant(companyId, async (tx) =>
      (
        await this.persistence.collections.documentAssociation.findAll({
          where: { companyId, runId: id, status: 'ACTIVE' },
          transaction: tx,
        })
      ).map(json),
    );
  }
  async createHold(
    companyId: number,
    actor: number,
    id: string,
    input: { reason: string; reference?: string },
  ) {
    const hold = await this.tenant(companyId, async (tx) => {
      const doc = await this.one(companyId, this.persistence.collections.document, id, tx);
      if (doc.status === 'DELETED') throw fail('Documento indisponível para bloqueio.', 409);
      if (doc.status === 'PENDING_DELETION') {
        const approved = await this.persistence.collections.documentDeletionRequest.findOne({
          where: { companyId, runId: id, status: 'APPROVED' }, transaction: tx,
        });
        if (approved) throw fail('A eliminação do documento já foi autorizada.', 409);
      }
      return this.record(
        companyId,
        this.persistence.collections.documentLegalHold,
        {
          id: randomUUID(),
          status: 'ACTIVE',
          runId: id,
          key: `hold:${id}:${randomUUID()}`,
          data: { ...input, createdBy: actor, createdAt: new Date().toISOString() },
        },
        tx,
      );
    });
    await this.audit.record({
      companyId,
      actorUserId: actor,
      action: 'DOCUMENT_LEGAL_HOLD_CREATED',
      entityType: 'DOCUMENT',
      entityId: id,
      after: input,
    });
    return json(hold);
  }
  async releaseHold(companyId: number, actor: number, holdId: string, reason: string) {
    const hold = await this.tenant(companyId, async tx => {
    const hold = await this.one(companyId, this.persistence.collections.documentLegalHold, holdId, tx);
    if (hold.status !== 'ACTIVE') throw fail('Retenção legal já encerrada.', 409);
    await this.persistence.update(hold, {
      status: 'RELEASED',
      data: {
        ...hold.data,
        releasedBy: actor,
        releaseReason: reason,
        releasedAt: new Date().toISOString(),
      },
    }, { transaction: tx });
    return hold;
    });
    return json(hold);
  }
  async requestDeletion(companyId: number, actor: number, id: string, reason: string) {
    const req = await this.tenant(companyId, async tx => {
    const doc = await this.one(companyId, this.persistence.collections.document, id, tx);
    if (['DELETED', 'PENDING_DELETION'].includes(doc.status))
      throw fail('Documento já está eliminado ou pendente de eliminação.', 409);
    if (doc.data.pendingVersionId && doc.data.pendingVersionId !== doc.data.currentVersionId)
      throw fail('Existe uma versão em processamento.', 409);
    const hold = await this.persistence.collections.documentLegalHold.findOne({
        where: { companyId, runId: id, status: 'ACTIVE' },
        transaction: tx,
      });
    if (hold) throw fail('Documento protegido por retenção legal.', 409);
    if (doc.data.retentionUntil && new Date(doc.data.retentionUntil) > new Date())
      throw fail('Prazo de retenção ainda não terminou.', 409);
      const r = await this.record(
        companyId,
        this.persistence.collections.documentDeletionRequest,
        {
          id: randomUUID(),
          status: 'PENDING',
          runId: id,
          key: `deletion:${id}:${randomUUID()}`,
          data: { requestedBy: actor, reason, requestedAt: new Date().toISOString(), previousStatus: doc.status },
        },
        tx,
      );
      await this.persistence.update(doc, { status: 'PENDING_DELETION' }, { transaction: tx });
      return r;
    });
    return json(req);
  }
  async decideDeletion(
    companyId: number,
    actor: number,
    requestId: string,
    approve: boolean,
    reason?: string,
  ) {
    const status = approve ? 'APPROVED' : 'REJECTED';
    const request = await this.tenant(companyId, async tx => {
    const request = await this.one(companyId, this.persistence.collections.documentDeletionRequest, requestId, tx);
    if (request.status !== 'PENDING') throw fail('Pedido já decidido.', 409);
    if (request.data.requestedBy === actor && approve)
      throw fail('O requerente não pode aprovar a própria eliminação.', 403);
      await this.persistence.update(
        request,
        {
          status,
          data: {
            ...request.data,
            decidedBy: actor,
            decisionReason: reason || null,
            decidedAt: new Date().toISOString(),
          },
        },
        { transaction: tx },
      );
      const doc = await this.one(
        companyId,
        this.persistence.collections.document,
        request.runId!,
        tx,
      );
      if (approve) {
        const hold = await this.persistence.collections.documentLegalHold.findOne({
          where: { companyId, runId: doc.id, status: 'ACTIVE' }, transaction: tx,
        });
        if (hold || Date.parse(doc.data.retentionUntil) > Date.now())
          throw fail('Documento protegido por retenção ou bloqueio legal.', 409);
      }
      await this.persistence.update(
        doc,
        { status: approve ? 'PENDING_DELETION' : request.data.previousStatus || (doc.data.currentVersionId ? 'ACTIVE' : 'REJECTED') },
        { transaction: tx },
      );
    return request;
    });
    if (approve && this.enqueue) await this.enqueue(companyId, 'DELETE', requestId, actor);
    return { ...json(request), status };
  }
  async processDeletion(companyId: number, requestId: string) {
    const request = await this.tenant(companyId, (tx) =>
      this.one(companyId, this.persistence.collections.documentDeletionRequest, requestId, tx),
    );
    if (request.status !== 'APPROVED') return { status: request.status };
    const doc = await this.tenant(companyId, (tx) =>
      this.one(companyId, this.persistence.collections.document, request.runId!, tx),
    );
    const versions = await this.tenant(companyId, (tx) =>
      this.persistence.collections.documentVersion.findAll({
        where: { companyId, runId: doc.id },
        transaction: tx,
      }),
    );
    for (const v of versions)
      if (v.data.storageKey) await this.storage.deleteObject(v.data.storageKey);
    const sessions = await this.tenant(companyId, (tx) =>
      this.persistence.collections.documentUploadSession.findAll({
        where: { companyId },
        transaction: tx,
      }),
    );
    for (const s of sessions)
      if (s.data.documentId === doc.id && s.data.storageKey?.includes('/quarantine/'))
        await this.storage.deleteObject(s.data.storageKey);
    await this.tenant(companyId, async (tx) => {
      await this.persistence.update(
        doc,
        { status: 'DELETED', data: { ...doc.data, deletedAt: new Date().toISOString() } },
        { transaction: tx },
      );
      const usage = await this.usage(companyId, tx),
        bytes = versions.filter(v => v.data.storageKey || v.status === 'QUARANTINED').reduce((total, v) => total + Number(v.data.sizeBytes || 0), 0);
      await this.persistence.update(
        usage,
        {
          data: {
            ...usage.data,
            usedBytes: Math.max(0, Number(usage.data.usedBytes || 0) - bytes),
          },
        },
        { transaction: tx },
      );
      await this.persistence.update(request, { status: 'COMPLETED' }, { transaction: tx });
    });
    return { documentId: doc.id, status: 'DELETED' };
  }
  async categories(companyId: number) {
    const existing = await this.tenant(companyId, (tx) =>
      this.persistence.collections.documentCategory.findAll({
        where: { companyId },
        transaction: tx,
      }),
    );
    if (existing.length) return existing.map(json);
    return this.tenant(companyId, async (tx) => {
      const rows = [];
      for (const category of DOCUMENT_CATEGORIES) {
        rows.push(
          await this.record(
            companyId,
            this.persistence.collections.documentCategory,
            {
              id: randomUUID(),
              status: 'ACTIVE',
              key: category.code,
              data: { ...category, system: true },
            },
            tx,
          ),
        );
      }
      return rows.map(json);
    });
  }
  async createCategory(
    companyId: number,
    input: { code: string; name: string; scope: string; confidentiality: string },
  ) {
    return this.tenant(companyId, async (tx) => {
      const row = await this.record(
        companyId,
        this.persistence.collections.documentCategory,
        { id: randomUUID(), status: 'ACTIVE', key: input.code, data: input },
        tx,
      );
      return json(row);
    });
  }
  async usageSummary(companyId: number) {
    return this.tenant(companyId, async (tx) => {
      const row = await this.usage(companyId, tx);
      return row.data;
    });
  }
  async administration(companyId: number, kind: 'uploads' | 'batches' | 'deletions' | 'holds' | 'reviews', page: number, limit: number, documentId?: string) {
    const collections: Record<typeof kind, DocumentCollection> = {
      uploads: 'documentUploadSession', batches: 'documentBatch', deletions: 'documentDeletionRequest',
      holds: 'documentLegalHold', reviews: 'documentValidation',
    };
    const columns: Record<typeof kind, string[]> = {
      uploads: ['name', 'documentId', 'expectedSizeBytes', 'mode', 'quarantineReason'],
      batches: ['total', 'failed', 'createdBy'],
      deletions: ['reason', 'requestedBy', 'decidedBy', 'decisionReason'],
      holds: ['reason', 'reference', 'createdBy', 'releasedBy'],
      reviews: ['submittedBy', 'decidedBy', 'reason', 'decidedAt'],
    };
    return this.tenant(companyId, async tx => {
      const store = this.persistence.collections[collections[kind]];
      const where = { companyId, ...(documentId ? { runId: documentId } : {}) };
      const rows = await store.findAll({ where, transaction: tx, limit, offset: (page - 1) * limit,
        order: [['createdAt', 'DESC'], ['id', 'DESC']] });
      const total = Number(await store.count({ where, transaction: tx }));
      return { page, limit, total, items: rows.map(row => ({
        id: row.id, status: row.status, documentId: row.runId, createdAt: row.createdAt,
        ...Object.fromEntries(columns[kind].map(key => [key, row.data[key]])),
      })) };
    });
  }
  async oversight(companyId: number) {
    return this.tenant(companyId, async tx => {
      const groups = await this.persistence.collections.document.count({ where: { companyId }, group: ['status'], transaction: tx });
      const storage = await this.persistence.collections.documentStorageUsage.findOne({ where: { companyId }, transaction: tx });
      return {
        byStatus: Object.fromEntries(Array.isArray(groups) ? groups.map(row => [row.status, Number(row.count)]) : []),
        storage: storage ? { usedBytes: storage.data.usedBytes, reservedBytes: storage.data.reservedBytes, quotaBytes: storage.data.quotaBytes } : null,
      };
    });
  }
  async getPolicy(companyId: number) {
    return this.tenant(companyId, async tx => {
      const policy = await this.persistence.collections.documentPolicy.findOne({
        where: { companyId, key: 'policy' }, transaction: tx,
      });
      const maximum = fileSizeLimit();
      return { requireValidation: true, defaultConfidentiality: 'RESTRICTED', ...policy?.data,
        maxFileBytes: Math.min(Number(policy?.data.maxFileBytes) || maximum, maximum) };
    });
  }
  async updatePolicy(companyId: number, actor: number, input: Record<string, unknown>) {
    const row = await this.tenant(companyId, async (tx) => {
      const old = await this.persistence.collections.documentPolicy.findOne({
        where: { companyId, key: 'policy' },
        transaction: tx,
      });
      if (old) {
        await this.persistence.update(
          old,
          { data: { ...old.data, ...input, updatedBy: actor } },
          { transaction: tx },
        );
        return old;
      }
      return this.record(
        companyId,
        this.persistence.collections.documentPolicy,
        { id: randomUUID(), status: 'ACTIVE', key: 'policy', data: { ...input, updatedBy: actor } },
        tx,
      );
    });
    await this.audit.record({
      companyId,
      actorUserId: actor,
      action: 'DOCUMENT_POLICY_UPDATED',
      entityType: 'DOCUMENT_POLICY',
      entityId: row.id,
      after: input,
    });
    return json(row);
  }
  async accessAudit(companyId: number, id?: string, page = 1, limit = 50) {
    return this.tenant(companyId, async (tx) =>
      (
        await this.persistence.collections.documentAccessLog.findAll({
          where: { companyId, ...(id ? { runId: id } : {}) },
          order: [['createdAt', 'DESC']],
          limit,
          offset: (page - 1) * limit,
          transaction: tx,
        })
      ).map(json),
    );
  }
}
