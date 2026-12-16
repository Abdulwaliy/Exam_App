import Dexie, { type Table } from 'dexie';

export interface LocalAnswerEntry {
  key: string; // `${attemptId}:${questionId}`
  attemptId: string;
  questionId: string;
  answerText: string;
  clientUpdatedAt: string;
  revision: number;
  synced: number; // 0 = pending sync, 1 = synced
}

class ExamOfflineDatabase extends Dexie {
  localAnswers!: Table<LocalAnswerEntry, string>;

  constructor() {
    super('SecureExamOfflineDB');
    this.version(1).stores({
      localAnswers: 'key, attemptId, [attemptId+synced]',
    });
  }
}

export const offlineDb = new ExamOfflineDatabase();

export async function saveLocalAnswer(params: {
  attemptId: string;
  questionId: string;
  answerText: string;
}): Promise<LocalAnswerEntry> {
  const key = `${params.attemptId}:${params.questionId}`;
  const existing = await offlineDb.localAnswers.get(key);
  const nextRevision = (existing?.revision ?? 0) + 1;
  const entry: LocalAnswerEntry = {
    key,
    attemptId: params.attemptId,
    questionId: params.questionId,
    answerText: params.answerText,
    clientUpdatedAt: new Date().toISOString(),
    revision: nextRevision,
    synced: 0,
  };
  await offlineDb.localAnswers.put(entry);
  return entry;
}

export async function seedLocalFromServer(
  attemptId: string,
  serverAnswers: Array<{ question_id: string; answer_text: string; client_updated_at: string; revision: number }>
): Promise<void> {
  for (const ans of serverAnswers) {
    const key = `${attemptId}:${ans.question_id}`;
    const local = await offlineDb.localAnswers.get(key);
    // Only overwrite local if there is no unsynced local draft with newer text
    if (!local || (local.synced === 1 && ans.revision >= local.revision)) {
      await offlineDb.localAnswers.put({
        key,
        attemptId,
        questionId: ans.question_id,
        answerText: ans.answer_text,
        clientUpdatedAt: ans.client_updated_at,
        revision: ans.revision,
        synced: 1,
      });
    }
  }
}

export async function getUnsyncedAnswers(attemptId: string): Promise<LocalAnswerEntry[]> {
  return offlineDb.localAnswers.where('[attemptId+synced]').equals([attemptId, 0]).toArray();
}

export async function getAllLocalAnswers(attemptId: string): Promise<LocalAnswerEntry[]> {
  return offlineDb.localAnswers.where('attemptId').equals(attemptId).toArray();
}

export async function markAnswersSynced(
  attemptId: string,
  syncedItems: Array<{ questionId: string; revision: number }>
): Promise<void> {
  for (const item of syncedItems) {
    const key = `${attemptId}:${item.questionId}`;
    const current = await offlineDb.localAnswers.get(key);
    // Only mark synced if the user hasn't typed a newer revision while the request was in flight
    if (current && current.revision <= item.revision) {
      await offlineDb.localAnswers.update(key, { synced: 1 });
    }
  }
}

export async function downloadLocalBackupReceipt(params: {
  studentId: string;
  quizCode: string;
  attemptId: string;
  paperVerificationCode?: string | null;
}): Promise<void> {
  const answers = await getAllLocalAnswers(params.attemptId);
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
