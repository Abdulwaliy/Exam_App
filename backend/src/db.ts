import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowUtcIso } from './time.js';
import type {
  AnswerRow,
  AttemptRow,
  AuditLogRow,
  ExamRow,
  GradeRow,
  ParsedQuestionInput,
  QuestionMode,
  QuestionRow,
} from './types.js';

interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (filename: string) => SqliteDatabase;
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.resolve(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const dbFile = process.env.DB_PATH || path.join(dataDir, 'exam_platform.sqlite');
export const db: SqliteDatabase = new DatabaseSync(dbFile);

export function initDatabase(): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS exams (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      course_code TEXT NOT NULL,
      quiz_code TEXT NOT NULL UNIQUE,
      question_mode TEXT NOT NULL DEFAULT 'STRUCTURED',
      pdf_url TEXT,
      start_time_utc TEXT NOT NULL,
      end_time_utc TEXT NOT NULL,
      allowed_student_ids TEXT NOT NULL DEFAULT '[]',
      shuffle_questions INTEGER NOT NULL DEFAULT 0,
      seb_required INTEGER NOT NULL DEFAULT 0,
      seb_config_key_hash TEXT,
      room_pin TEXT,
      manual_start INTEGER NOT NULL DEFAULT 0,
      is_started INTEGER NOT NULL DEFAULT 1,
      duration_minutes INTEGER NOT NULL DEFAULT 90,
      created_at_utc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      exam_id TEXT NOT NULL,
      order_index INTEGER NOT NULL,
      prompt TEXT NOT NULL,
      question_type TEXT NOT NULL DEFAULT 'ESSAY',
      options_json TEXT NOT NULL DEFAULT '[]',
      correct_option TEXT,
      marks REAL NOT NULL DEFAULT 10,
      FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS attempts (
      id TEXT PRIMARY KEY,
      exam_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      student_name TEXT NOT NULL,
      session_token TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'WAITING',
      is_online INTEGER NOT NULL DEFAULT 1,
      break_paused_timer INTEGER NOT NULL DEFAULT 0,
      break_allow_close INTEGER NOT NULL DEFAULT 0,
      pause_started_at_utc TEXT,
      paused_seconds INTEGER NOT NULL DEFAULT 0,
      bonus_seconds INTEGER NOT NULL DEFAULT 0,
      paper_switched_at_utc TEXT,
      paper_verification_code TEXT,
      paper_return_requested INTEGER NOT NULL DEFAULT 0,
      client_ip TEXT NOT NULL DEFAULT 'unknown',
      security_flags INTEGER NOT NULL DEFAULT 0,
      went_offline_at_utc TEXT,
      submitted_at_utc TEXT,
      last_seen_utc TEXT NOT NULL,
      UNIQUE(exam_id, student_id),
      FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS answers (
      attempt_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      answer_text TEXT NOT NULL DEFAULT '',
      client_updated_at TEXT NOT NULL,
      server_updated_at TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (attempt_id, question_id),
      FOREIGN KEY (attempt_id) REFERENCES attempts(id) ON DELETE CASCADE,
      FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS grades (
      attempt_id TEXT NOT NULL,
      question_id TEXT NOT NULL,
      awarded_marks REAL NOT NULL DEFAULT 0,
      feedback TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (attempt_id, question_id),
      FOREIGN KEY (attempt_id) REFERENCES attempts(id) ON DELETE CASCADE,
      FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exam_id TEXT NOT NULL,
      attempt_id TEXT,
      student_id TEXT,
      event_type TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      prev_hash TEXT NOT NULL DEFAULT 'GENESIS',
      entry_hash TEXT NOT NULL DEFAULT '',
      created_at_utc TEXT NOT NULL
    );
  `);

  // Safe migrations for existing local SQLite databases
  const examCols = db.prepare(`PRAGMA table_info(exams)`).all() as Array<{ name: string }>;
  if (!examCols.some((c) => c.name === 'room_pin')) {
    db.exec(`ALTER TABLE exams ADD COLUMN room_pin TEXT;`);
  }
  if (!examCols.some((c) => c.name === 'manual_start')) {
    db.exec(`ALTER TABLE exams ADD COLUMN manual_start INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!examCols.some((c) => c.name === 'is_started')) {
    db.exec(`ALTER TABLE exams ADD COLUMN is_started INTEGER NOT NULL DEFAULT 1;`);
  }
  if (!examCols.some((c) => c.name === 'duration_minutes')) {
    db.exec(`ALTER TABLE exams ADD COLUMN duration_minutes INTEGER NOT NULL DEFAULT 90;`);
  }

  const attemptCols = db.prepare(`PRAGMA table_info(attempts)`).all() as Array<{ name: string }>;
  if (!attemptCols.some((c) => c.name === 'paper_return_requested')) {
    db.exec(`ALTER TABLE attempts ADD COLUMN paper_return_requested INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!attemptCols.some((c) => c.name === 'client_ip')) {
    db.exec(`ALTER TABLE attempts ADD COLUMN client_ip TEXT NOT NULL DEFAULT 'unknown';`);
  }
  if (!attemptCols.some((c) => c.name === 'security_flags')) {
    db.exec(`ALTER TABLE attempts ADD COLUMN security_flags INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!attemptCols.some((c) => c.name === 'went_offline_at_utc')) {
    db.exec(`ALTER TABLE attempts ADD COLUMN went_offline_at_utc TEXT;`);
  }

  const auditCols = db.prepare(`PRAGMA table_info(audit_logs)`).all() as Array<{ name: string }>;
  if (!auditCols.some((c) => c.name === 'prev_hash')) {
    db.exec(`ALTER TABLE audit_logs ADD COLUMN prev_hash TEXT NOT NULL DEFAULT 'GENESIS';`);
  }
  if (!auditCols.some((c) => c.name === 'entry_hash')) {
    db.exec(`ALTER TABLE audit_logs ADD COLUMN entry_hash TEXT NOT NULL DEFAULT '';`);
  }

  seedSyntheticExamsIfEmpty();
}

export function computeAuditHash(params: {
  prevHash: string;
  examId: string;
  attemptId: string | null;
  studentId: string | null;
  eventType: string;
  details: string;
  createdAtUtc: string;
}): string {
  return crypto
    .createHash('sha256')
    .update(
      `${params.prevHash}|${params.examId}|${params.attemptId || ''}|${params.studentId || ''}|${
        params.eventType
      }|${params.details}|${params.createdAtUtc}`,
      'utf8'
    )
    .digest('hex');
}

export function logAuditEvent(params: {
  examId: string;
  attemptId?: string | null;
  studentId?: string | null;
  eventType: string;
  details: string;
}): AuditLogRow {
  const lastRow = db
    .prepare(`SELECT entry_hash FROM audit_logs WHERE exam_id = ? ORDER BY id DESC LIMIT 1`)
    .get(params.examId) as { entry_hash: string } | undefined;

  const prevHash = lastRow?.entry_hash || 'GENESIS';
  const createdAtUtc = nowUtcIso();
  const attemptId = params.attemptId ?? null;
  const studentId = params.studentId ?? null;

  const entryHash = computeAuditHash({
    prevHash,
    examId: params.examId,
    attemptId,
    studentId,
    eventType: params.eventType,
    details: params.details,
    createdAtUtc,
  });

  const info = db
    .prepare(
      `INSERT INTO audit_logs (
        exam_id, attempt_id, student_id, event_type, details, prev_hash, entry_hash, created_at_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.examId,
      attemptId,
      studentId,
      params.eventType,
      params.details,
      prevHash,
      entryHash,
      createdAtUtc
    );

  return db
    .prepare(`SELECT * FROM audit_logs WHERE id = ?`)
    .get(Number(info.lastInsertRowid)) as AuditLogRow;
}

export function verifyAuditChainForExam(examId: string): {
  valid: boolean;
  checkedCount: number;
  brokenAtId?: number;
} {
  const rows = db
    .prepare(`SELECT * FROM audit_logs WHERE exam_id = ? ORDER BY id ASC`)
    .all(examId) as AuditLogRow[];

  let expectedPrev = 'GENESIS';
  for (const row of rows) {
    // Legacy pre-Week-2 rows without entry_hash are skipped gracefully
    if (!row.entry_hash) continue;
    if (row.prev_hash !== expectedPrev) {
      return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
    }
    const recomputed = computeAuditHash({
      prevHash: row.prev_hash,
      examId: row.exam_id,
      attemptId: row.attempt_id,
      studentId: row.student_id,
      eventType: row.event_type,
      details: row.details,
      createdAtUtc: row.created_at_utc,
    });
    if (recomputed !== row.entry_hash) {
      return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
    }
    expectedPrev = row.entry_hash;
  }
  return { valid: true, checkedCount: rows.length };
}

export function incrementSecurityFlags(attemptId: string): void {
  db.prepare(`UPDATE attempts SET security_flags = security_flags + 1 WHERE id = ?`).run(attemptId);
}

export function deleteExamById(examId: string): void {
  db.prepare(`DELETE FROM audit_logs WHERE exam_id = ?`).run(examId);
  db.prepare(`DELETE FROM exams WHERE id = ?`).run(examId);
}

export function createExamWithQuestions(input: {
  title: string;
  course_code: string;
  quiz_code: string;
  question_mode: QuestionMode;
  pdf_url?: string | null;
  start_time_utc: string;
  end_time_utc: string;
  allowed_student_ids?: string[];
  shuffle_questions?: boolean;
  seb_required?: boolean;
  seb_config_key_hash?: string | null;
  room_pin?: string | null;
  manual_start?: boolean;
  duration_minutes?: number;
  questions: ParsedQuestionInput[];
}): ExamRow {
  const examId = crypto.randomUUID();
  const createdAt = nowUtcIso();
  const normalizedCode = input.quiz_code.trim().toUpperCase();
  const manualStart = input.manual_start ? 1 : 0;
  const isStarted = manualStart === 1 ? 0 : 1;
  const durationMins = Math.max(1, Math.round(Number(input.duration_minutes) || 90));

  db.prepare(
    `INSERT INTO exams (
      id, title, course_code, quiz_code, question_mode, pdf_url,
      start_time_utc, end_time_utc, allowed_student_ids,
      shuffle_questions, seb_required, seb_config_key_hash, room_pin,
      manual_start, is_started, duration_minutes, created_at_utc
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    examId,
    input.title.trim(),
    input.course_code.trim(),
    normalizedCode,
    input.question_mode,
    input.pdf_url ?? null,
    new Date(input.start_time_utc).toISOString(),
    new Date(input.end_time_utc).toISOString(),
    JSON.stringify(input.allowed_student_ids ?? []),
    input.shuffle_questions ? 1 : 0,
    input.seb_required ? 1 : 0,
    input.seb_config_key_hash?.trim() || null,
    input.room_pin?.trim() || null,
    manualStart,
    isStarted,
    durationMins,
    createdAt
  );

  const insertQ = db.prepare(
    `INSERT INTO questions (
      id, exam_id, order_index, prompt, question_type, options_json, correct_option, marks
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  input.questions.forEach((q, idx) => {
    insertQ.run(
      crypto.randomUUID(),
      examId,
      idx + 1,
      q.prompt,
      q.question_type,
      JSON.stringify(q.options ?? []),
      q.correct_option ?? null,
      q.marks ?? 10
    );
  });

  logAuditEvent({
    examId,
    eventType: 'EXAM_CREATED',
    details: `Created exam "${input.title}" (${normalizedCode}) with ${input.questions.length} question(s).`,
  });

  return getExamById(examId)!;
}

export function getAllExams(): ExamRow[] {
  return db.prepare(`SELECT * FROM exams ORDER BY created_at_utc DESC`).all() as ExamRow[];
}

export function getExamById(examId: string): ExamRow | undefined {
  return db.prepare(`SELECT * FROM exams WHERE id = ?`).get(examId) as ExamRow | undefined;
}

export function getExamByQuizCode(quizCode: string): ExamRow | undefined {
  return db
    .prepare(`SELECT * FROM exams WHERE UPPER(quiz_code) = UPPER(?)`)
    .get(quizCode.trim()) as ExamRow | undefined;
}

export function getQuestionsForExam(examId: string): QuestionRow[] {
  return db
    .prepare(`SELECT * FROM questions WHERE exam_id = ? ORDER BY order_index ASC`)
    .all(examId) as QuestionRow[];
}

export function getAttemptsForExam(examId: string): AttemptRow[] {
  return db
    .prepare(`SELECT * FROM attempts WHERE exam_id = ? ORDER BY student_id ASC`)
    .all(examId) as AttemptRow[];
}

export function getAttemptById(attemptId: string): AttemptRow | undefined {
  return db.prepare(`SELECT * FROM attempts WHERE id = ?`).get(attemptId) as AttemptRow | undefined;
}

export function getAttemptByExamAndStudent(examId: string, studentId: string): AttemptRow | undefined {
  return db
    .prepare(`SELECT * FROM attempts WHERE exam_id = ? AND UPPER(student_id) = UPPER(?)`)
    .get(examId, studentId.trim()) as AttemptRow | undefined;
}

export function getAnswersForAttempt(attemptId: string): AnswerRow[] {
  return db
    .prepare(`SELECT * FROM answers WHERE attempt_id = ?`)
    .all(attemptId) as AnswerRow[];
}

export function getGradesForAttempt(attemptId: string): GradeRow[] {
  return db
    .prepare(`SELECT * FROM grades WHERE attempt_id = ?`)
    .all(attemptId) as GradeRow[];
}

export function getAuditLogsForExam(examId: string, limit = 200): AuditLogRow[] {
  return db
    .prepare(`SELECT * FROM audit_logs WHERE exam_id = ? ORDER BY id DESC LIMIT ?`)
    .all(examId, limit) as AuditLogRow[];
}

export function upsertAnswer(params: {
  attemptId: string;
  questionId: string;
  answerText: string;
  clientUpdatedAt: string;
  revision: number;
}): AnswerRow {
  const existing = db
    .prepare(`SELECT * FROM answers WHERE attempt_id = ? AND question_id = ?`)
    .get(params.attemptId, params.questionId) as AnswerRow | undefined;

  const serverNow = nowUtcIso();
  const nextRevision = existing ? Math.max(existing.revision + 1, params.revision) : Math.max(1, params.revision);

  db.prepare(
    `INSERT INTO answers (attempt_id, question_id, answer_text, client_updated_at, server_updated_at, revision)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(attempt_id, question_id) DO UPDATE SET
       answer_text = excluded.answer_text,
       client_updated_at = excluded.client_updated_at,
       server_updated_at = excluded.server_updated_at,
       revision = excluded.revision`
  ).run(
    params.attemptId,
    params.questionId,
    params.answerText,
    params.clientUpdatedAt || serverNow,
    serverNow,
    nextRevision
  );

  return db
    .prepare(`SELECT * FROM answers WHERE attempt_id = ? AND question_id = ?`)
    .get(params.attemptId, params.questionId) as AnswerRow;
}

export function upsertGrade(params: {
  attemptId: string;
  questionId: string;
  awardedMarks: number;
  feedback: string;
}): GradeRow {
  db.prepare(
    `INSERT INTO grades (attempt_id, question_id, awarded_marks, feedback)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(attempt_id, question_id) DO UPDATE SET
       awarded_marks = excluded.awarded_marks,
       feedback = excluded.feedback`
  ).run(params.attemptId, params.questionId, params.awardedMarks, params.feedback);

  return db
    .prepare(`SELECT * FROM grades WHERE attempt_id = ? AND question_id = ?`)
    .get(params.attemptId, params.questionId) as GradeRow;
}

function seedSyntheticExamsIfEmpty(): void {
  const countRow = db.prepare(`SELECT COUNT(*) as cnt FROM exams`).get() as { cnt: number };
  if (countRow.cnt > 0) return;

  const now = Date.now();
  const fiveMinAgo = new Date(now - 5 * 60 * 1000).toISOString();
  const ninetyMinAhead = new Date(now + 90 * 60 * 1000).toISOString();

  createExamWithQuestions({
    title: 'Synthetic Mock Exam — Systems Neuroscience & Perception',
    course_code: 'NEURO 101',
    quiz_code: 'NEURO-101',
    question_mode: 'STRUCTURED',
    start_time_utc: fiveMinAgo,
    end_time_utc: ninetyMinAhead,
    shuffle_questions: false,
    seb_required: false,
    questions: [
      {
        prompt:
          'Explain how binocular rivalry challenges strictly feedforward models of visual awareness. Discuss both V1 and higher-order cortical contributions in your essay.',
        question_type: 'ESSAY',
        marks: 25,
      },
      {
        prompt:
          'Compare multi-unit activity (MUA) and local field potentials (LFP) in terms of spatial resolution and what neural processes each signal primarily reflects.',
        question_type: 'ESSAY',
        marks: 20,
      },
      {
        prompt:
          'Briefly define perceptual suppression in a flash-suppression (BFS) paradigm (3–5 sentences).',
        question_type: 'SHORT_ANSWER',
        marks: 10,
      },
      {
        prompt:
          'Which brain area is classically considered the primary entry stage of cortical visual processing?',
        question_type: 'MCQ',
        options: [
          'A. Primary Visual Cortex (V1)',
          'B. Inferior Temporal Cortex (IT)',
          'C. Prefrontal Cortex (PFC)',
          'D. Hippocampus',
        ],
        correct_option: 'A. Primary Visual Cortex (V1)',
        marks: 5,
      },
    ],
  });

  createExamWithQuestions({
    title: 'Synthetic Concurrent Class Exam — Distributed Systems Principles',
    course_code: 'CS 204',
    quiz_code: 'CS-204',
    question_mode: 'STRUCTURED',
    start_time_utc: fiveMinAgo,
    end_time_utc: ninetyMinAhead,
    shuffle_questions: false,
    seb_required: false,
    questions: [
      {
        prompt:
          'Design an offline-first state synchronization protocol for unreliable classroom Wi-Fi. Explain how local persistence, monotonic sequence numbers, and server timestamps prevent lost updates.',
        question_type: 'ESSAY',
        marks: 30,
      },
      {
        prompt:
          'Why must a secure examination timer rely on an authoritative server clock rather than the client operating system clock?',
        question_type: 'SHORT_ANSWER',
        marks: 10,
      },
    ],
  });
}
