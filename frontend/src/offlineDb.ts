import Dexie, { type Table } from 'dexie';

export interface EncryptedLocalAnswerRow {
  key: string; // `${attemptId}:${questionId}`
  attemptId: string;
  questionId: string;
  cipherB64: string;
  ivB64: string;
  clientUpdatedAt: string;
  revision: number;
  signature: string;
  synced: number; // 0 = pending sync, 1 = synced
}

export interface DecryptedLocalAnswer {
  key: string;
  attemptId: string;
  questionId: string;
  answerText: string;
  clientUpdatedAt: string;
  revision: number;
  signature: string;
  synced: number;
}

class ExamOfflineDatabase extends Dexie {
  encryptedAnswers!: Table<EncryptedLocalAnswerRow, string>;

  constructor() {
    super('SecureExamOfflineDB_v2');
    this.version(1).stores({
      encryptedAnswers: 'key, attemptId, [attemptId+synced]',
    });
  }
}

export const offlineDb = new ExamOfflineDatabase();

// ---------------------------------------------------------------------------
// Web Crypto AES-GCM Encryption + SHA-256 Integrity Signing
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(sessionToken: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest('SHA-256', enc.encode(`aes-key:${sessionToken}`));
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function computePayloadSignature(params: {
  attemptId: string;
  questionId: string;
  revision: number;
  clientUpdatedAt: string;
  answerText: string;
  sessionToken: string;
}): Promise<string> {
  const enc = new TextEncoder();
  const raw = `${params.attemptId}|${params.questionId}|${params.revision}|${params.clientUpdatedAt}|${params.answerText}|${params.sessionToken}`;
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(raw));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function encryptText(plainText: string, sessionToken: string): Promise<{ cipherB64: string; ivB64: string }> {
  const key = await deriveAesKey(sessionToken);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plainText);
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  return {
    cipherB64: bytesToBase64(new Uint8Array(cipherBuf)),
    ivB64: bytesToBase64(iv),
  };
}

async function decryptText(cipherB64: string, ivB64: string, sessionToken: string): Promise<string> {
  const key = await deriveAesKey(sessionToken);
  const iv = base64ToBytes(ivB64);
  const cipher = base64ToBytes(cipherB64);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    cipher as BufferSource
  );
  return new TextDecoder().decode(plainBuf);
}

// ---------------------------------------------------------------------------
// Local-First Encrypted CRUD Operations
// ---------------------------------------------------------------------------

export async function saveLocalAnswer(params: {
  attemptId: string;
  questionId: string;
  answerText: string;
  sessionToken: string;
}): Promise<DecryptedLocalAnswer> {
  const key = `${params.attemptId}:${params.questionId}`;
  const existing = await offlineDb.encryptedAnswers.get(key);
  const nextRevision = (existing?.revision ?? 0) + 1;
  const clientUpdatedAt = new Date().toISOString();

  const [{ cipherB64, ivB64 }, signature] = await Promise.all([
    encryptText(params.answerText, params.sessionToken),
    computePayloadSignature({
      attemptId: params.attemptId,
      questionId: params.questionId,
      revision: nextRevision,
      clientUpdatedAt,
      answerText: params.answerText,
      sessionToken: params.sessionToken,
    }),
  ]);

  const row: EncryptedLocalAnswerRow = {
    key,
    attemptId: params.attemptId,
    questionId: params.questionId,
    cipherB64,
    ivB64,
    clientUpdatedAt,
    revision: nextRevision,
    signature,
    synced: 0,
  };
  await offlineDb.encryptedAnswers.put(row);

  return {
    key,
    attemptId: params.attemptId,
    questionId: params.questionId,
    answerText: params.answerText,
    clientUpdatedAt,
    revision: nextRevision,
    signature,
    synced: 0,
  };
}

export async function seedLocalFromServer(
  attemptId: string,
  sessionToken: string,
  serverAnswers: Array<{ question_id: string; answer_text: string; client_updated_at: string; revision: number }>
): Promise<void> {
  for (const ans of serverAnswers) {
    const key = `${attemptId}:${ans.question_id}`;
    const local = await offlineDb.encryptedAnswers.get(key);
    if (!local || (local.synced === 1 && ans.revision >= local.revision)) {
      const [{ cipherB64, ivB64 }, signature] = await Promise.all([
        encryptText(ans.answer_text, sessionToken),
        computePayloadSignature({
          attemptId,
          questionId: ans.question_id,
          revision: ans.revision,
          clientUpdatedAt: ans.client_updated_at,
          answerText: ans.answer_text,
          sessionToken,
        }),
      ]);
      await offlineDb.encryptedAnswers.put({
        key,
        attemptId,
        questionId: ans.question_id,
        cipherB64,
        ivB64,
        clientUpdatedAt: ans.client_updated_at,
        revision: ans.revision,
        signature,
        synced: 1,
      });
    }
  }
}

async function decryptRows(
  rows: EncryptedLocalAnswerRow[],
  sessionToken: string
): Promise<DecryptedLocalAnswer[]> {
  const out: DecryptedLocalAnswer[] = [];
  for (const r of rows) {
    try {
      const answerText = await decryptText(r.cipherB64, r.ivB64, sessionToken);
      const freshSignature = await computePayloadSignature({
        attemptId: r.attemptId,
        questionId: r.questionId,
        revision: r.revision,
        clientUpdatedAt: r.clientUpdatedAt,
        answerText,
        sessionToken,
      });
      out.push({
        key: r.key,
        attemptId: r.attemptId,
        questionId: r.questionId,
        answerText,
        clientUpdatedAt: r.clientUpdatedAt,
        revision: r.revision,
        signature: freshSignature,
        synced: r.synced,
      });
    } catch {
      // If sessionToken rotated (e.g., after crash re-entry), skip unreadable stale ciphertext
    }
  }
  return out;
}

export async function getUnsyncedAnswers(
  attemptId: string,
  sessionToken: string
): Promise<DecryptedLocalAnswer[]> {
  const rows = await offlineDb.encryptedAnswers
    .where('[attemptId+synced]')
    .equals([attemptId, 0])
    .toArray();
  return decryptRows(rows, sessionToken);
}

export async function getAllLocalAnswers(
  attemptId: string,
  sessionToken: string
): Promise<DecryptedLocalAnswer[]> {
  const rows = await offlineDb.encryptedAnswers.where('attemptId').equals(attemptId).toArray();
  return decryptRows(rows, sessionToken);
}

export async function markAnswersSynced(
  attemptId: string,
  syncedItems: Array<{ questionId: string; revision: number }>
): Promise<void> {
  for (const item of syncedItems) {
    const key = `${attemptId}:${item.questionId}`;
    const current = await offlineDb.encryptedAnswers.get(key);
    if (current && current.revision <= item.revision) {
      await offlineDb.encryptedAnswers.update(key, { synced: 1 });
    }
  }
}

export async function clearLocalAttemptCache(attemptId: string): Promise<void> {
  await offlineDb.encryptedAnswers.where('attemptId').equals(attemptId).delete();
}

export async function downloadLocalBackupReceipt(params: {
  studentId: string;
  quizCode: string;
  attemptId: string;
  sessionToken: string;
  paperVerificationCode?: string | null;
}): Promise<void> {
  const answers = await getAllLocalAnswers(params.attemptId, params.sessionToken);
  const payload = {
    exportedAtUtc: new Date().toISOString(),
    studentId: params.studentId,
    quizCode: params.quizCode,
    attemptId: params.attemptId,
    paperVerificationCode: params.paperVerificationCode || null,
    answers: answers.map((a) => ({
      questionId: a.questionId,
      answerText: a.answerText,
      clientUpdatedAt: a.clientUpdatedAt,
      revision: a.revision,
      signature: a.signature,
      syncedToServer: a.synced === 1,
    })),
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${params.quizCode}_${params.studentId}_exam_backup.json`;
  a.click();
  URL.revokeObjectURL(url);
}
