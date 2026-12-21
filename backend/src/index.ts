import cors from 'cors';
import crypto from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import { Server as SocketIOServer } from 'socket.io';
import {
  createExamWithQuestions,
  db,
  deleteExamById,
  getAllExams,
  getAnswersForAttempt,
  getAttemptByExamAndStudent,
  getAttemptById,
  getAttemptsForExam,
  getAuditLogsForExam,
  getExamById,
  getExamByQuizCode,
  getGradesForAttempt,
  getQuestionsForExam,
  incrementSecurityFlags,
  initDatabase,
  logAuditEvent,
  upsertAnswer,
  upsertGrade,
  verifyAuditChainForExam,
} from './db.js';
import { parseQuestionsFromCsv, parseQuestionsFromDocx, parseQuestionsFromPlainText } from './parsers.js';
import { generateSebConfigXml } from './seb.js';
import {
  checkRateLimit,
  countWords,
  createExaminerToken,
  getClientIp,
  securityHeadersMiddleware,
  verifyExaminerToken,
  verifyOfflineSignature,
} from './security.js';
import {
  generatePaperVerificationCode,
  getEffectiveEndTimeMs,
  getRemainingSeconds,
  getTotalPausedSeconds,
  isExamUnlocked,
  nowUtcIso,
} from './time.js';
import type { AnswerRow, AttemptRow, AuditLogRow, ExamRow, QuestionRow } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsDir = path.resolve(__dirname, '..', 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

initDatabase();

const EXAMINER_PASSCODE = process.env.EXAMINER_PASSCODE || 'examiner2027';
const pendingReentryTokens = new Map<string, string>(); // attemptId -> pendingToken
const activeSocketToAttempt = new Map<string, string>(); // socket.id -> attemptId

const unlockedExams = new Set<string>();
for (const exam of getAllExams()) {
  if (isExamUnlocked(exam)) {
    unlockedExams.add(exam.id);
  }
}

const app = express();
app.use(securityHeadersMiddleware);
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use('/uploads', express.static(uploadsDir));

const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

const pdfUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const safeBase = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${safeBase}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
});

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: { origin: '*' },
});

// ---------------------------------------------------------------------------
// Helpers: Serialization, Option Shuffling, SEB Verification & Auth
// ---------------------------------------------------------------------------

function enrichAttempt(exam: ExamRow, attempt: AttemptRow, nowMs = Date.now()) {
  const effectiveEndMs = getEffectiveEndTimeMs(exam, attempt, nowMs);
  return {
    ...attempt,
    is_online: attempt.is_online === 1,
    break_paused_timer: attempt.break_paused_timer === 1,
    break_allow_close: attempt.break_allow_close === 1,
    paper_return_requested: attempt.paper_return_requested === 1,
    total_paused_seconds: getTotalPausedSeconds(attempt, nowMs),
    remaining_seconds: getRemainingSeconds(exam, attempt, nowMs),
    effective_end_utc: new Date(effectiveEndMs).toISOString(),
  };
}

function sanitizeQuestionsForStudent(exam: ExamRow, attempt: AttemptRow, questions: QuestionRow[]) {
  const mapped = questions.map((q) => {
    const rawOptions = JSON.parse(q.options_json || '[]') as string[];
    let options = rawOptions;
    // Per-student deterministic MCQ option shuffling when shuffle_questions is enabled
    if (exam.shuffle_questions === 1 && rawOptions.length > 1) {
      options = [...rawOptions].sort((optA, optB) => {
        const ha = crypto.createHash('md5').update(`${attempt.id}:${q.id}:${optA}`).digest('hex');
        const hb = crypto.createHash('md5').update(`${attempt.id}:${q.id}:${optB}`).digest('hex');
        return ha.localeCompare(hb);
      });
    }
    return {
      id: q.id,
      exam_id: q.exam_id,
      order_index: q.order_index,
      prompt: q.prompt,
      question_type: q.question_type,
      options,
      marks: q.marks,
    };
  });

  if (exam.shuffle_questions === 1) {
    return [...mapped].sort((a, b) => {
      const ha = crypto.createHash('md5').update(`${attempt.id}:${a.id}`).digest('hex');
      const hb = crypto.createHash('md5').update(`${attempt.id}:${b.id}`).digest('hex');
      return ha.localeCompare(hb);
    });
  }
  return mapped;
}

function verifySebHeaders(params: {
  exam: ExamRow;
  configKeyHeader?: string;
  userAgent?: string;
  fullUrl?: string;
}): { ok: boolean; reason?: string } {
  const { exam } = params;
  if (exam.seb_required !== 1) return { ok: true };

  const headerConfigHash = (params.configKeyHeader || '').trim().toLowerCase();
  const userAgent = params.userAgent || '';
  const expected = (exam.seb_config_key_hash || '').trim().toLowerCase();

  if (!expected) {
    if (!userAgent.includes('SEB')) {
      return {
        ok: false,
        reason: 'This exam must be opened inside Safe Exam Browser (SEB). Standard browsers are blocked.',
      };
    }
    return { ok: true };
  }

  if (!headerConfigHash) {
    return {
      ok: false,
      reason: 'Safe Exam Browser ConfigKeyHash header missing. Please launch using the official .seb file.',
    };
  }

  const saltedHash = params.fullUrl
    ? crypto
        .createHash('sha256')
        .update(params.fullUrl + expected)
        .digest('hex')
        .toLowerCase()
    : '';

  if (headerConfigHash !== expected && (!saltedHash || headerConfigHash !== saltedHash)) {
    return {
      ok: false,
      reason: 'Invalid Safe Exam Browser configuration key. Ensure you are using the unmodified .seb file.',
    };
  }
  return { ok: true };
}

function verifySebRequest(req: Request, exam: ExamRow): { ok: boolean; reason?: string } {
  const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  return verifySebHeaders({
    exam,
    configKeyHeader: req.header('x-safeexambrowser-configkeyhash'),
    userAgent: req.header('user-agent'),
    fullUrl,
  });
}

function requireExaminer(req: Request, res: Response, next: NextFunction): void {
  const token = req.header('x-examiner-token') || (req.query.token as string | undefined) || '';
  if (!verifyExaminerToken(token)) {
    res.status(401).json({ error: 'Unauthorized or expired examiner session.' });
    return;
  }
  next();
}

function autoGradeMcqIfApplicable(examId: string, attemptId: string, questionId: string, answerText: string): void {
  const q = db
    .prepare(`SELECT * FROM questions WHERE id = ? AND exam_id = ?`)
    .get(questionId, examId) as QuestionRow | undefined;
  if (!q || q.question_type !== 'MCQ' || !q.correct_option) return;

  const isCorrect = answerText.trim().toLowerCase() === q.correct_option.trim().toLowerCase();
  upsertGrade({
    attemptId,
    questionId,
    awardedMarks: isCorrect ? q.marks : 0,
    feedback: isCorrect ? 'Auto-graded MCQ (Correct)' : 'Auto-graded MCQ (Incorrect)',
  });
}

function emitAuditEntry(examId: string, row: AuditLogRow): void {
  io.to(`examiner:exam:${examId}`).emit('dashboard:audit_added', row);
}

function broadcastAttemptUpdate(exam: ExamRow, attemptId: string): void {
  const updated = getAttemptById(attemptId);
  if (!updated) return;
  const enriched = enrichAttempt(exam, updated);
  io.to(`attempt:${attemptId}`).emit('attempt:updated', {
    attempt: enriched,
    server_time_utc: nowUtcIso(),
  });
  io.to(`examiner:exam:${exam.id}`).emit('dashboard:attempt_updated', {
    exam_id: exam.id,
    attempt: enriched,
    server_time_utc: nowUtcIso(),
  });
  io.to('examiners').emit('examiners:summary_tick', {
    exam_id: exam.id,
    server_time_utc: nowUtcIso(),
  });
}

/**
 * Central validated answer processor:
 * - Verifies optional SHA-256 client integrity signature (detects tampered IndexedDB entries)
 * - Enforces strict offline grace window (post-deadline sync only allowed if server observed student offline prior to deadline)
 * - Detects suspicious typing bursts (>= 80 new words in < 4 seconds)
 */
function processStudentAnswerUpdate(params: {
  exam: ExamRow;
  attempt: AttemptRow;
  update: {
    questionId: string;
    answerText: string;
    clientUpdatedAt: string;
    revision: number;
    signature?: string;
  };
  nowMs: number;
}): { ok: boolean; saved?: AnswerRow; error?: string } {
  const { exam, attempt, update, nowMs } = params;

  // 1. Verify cryptographic offline integrity signature if supplied
  if (
    !verifyOfflineSignature({
      attemptId: attempt.id,
      questionId: update.questionId,
      revision: update.revision || 1,
      clientUpdatedAt: update.clientUpdatedAt,
      answerText: update.answerText,
      sessionToken: attempt.session_token,
      signature: update.signature,
    })
  ) {
    incrementSecurityFlags(attempt.id);
    const audit = logAuditEvent({
      examId: exam.id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'TAMPERED_PAYLOAD_REJECTED',
      details: `Rejected answer update for question ${update.questionId}: integrity signature mismatch.`,
    });
    emitAuditEntry(exam.id, audit);
    broadcastAttemptUpdate(exam, attempt.id);
    return { ok: false, error: 'Answer integrity signature verification failed.' };
  }

  // 2. Enforce authoritative deadline & strict offline grace rule
  const effectiveEndMs = getEffectiveEndTimeMs(exam, attempt, nowMs);
  if (nowMs > effectiveEndMs) {
    const wentOfflineMs = attempt.went_offline_at_utc ? Date.parse(attempt.went_offline_at_utc) : null;
    const clientWriteMs = Date.parse(update.clientUpdatedAt);
    const eligibleForOfflineRecovery =
      wentOfflineMs !== null &&
      wentOfflineMs <= effectiveEndMs &&
      !Number.isNaN(clientWriteMs) &&
      clientWriteMs <= effectiveEndMs + 5000 &&
      nowMs <= effectiveEndMs + 30 * 60 * 1000;

    if (!eligibleForOfflineRecovery) {
      return { ok: false, error: 'Exam submission deadline has passed.' };
    }
  }

  // 3. Respect paper-switch freeze timestamp
  if (
    attempt.status === 'SWITCHED_TO_PAPER' &&
    attempt.paper_switched_at_utc &&
    Date.parse(update.clientUpdatedAt) > Date.parse(attempt.paper_switched_at_utc) + 5000
  ) {
    return { ok: false, error: 'Digital attempt is frozen while switched to paper.' };
  }

  // 4. Typing-burst anomaly check (>= 80 words added in < 4 seconds)
  const previous = db
    .prepare(`SELECT * FROM answers WHERE attempt_id = ? AND question_id = ?`)
    .get(attempt.id, update.questionId) as AnswerRow | undefined;

  const prevWords = previous ? countWords(previous.answer_text) : 0;
  const nextWords = countWords(update.answerText);
  const wordDelta = nextWords - prevWords;
  const elapsedSec = previous
    ? Math.max(0.1, (nowMs - Date.parse(previous.server_updated_at)) / 1000)
    : 0.5;

  if (wordDelta >= 80 && elapsedSec < 4) {
    incrementSecurityFlags(attempt.id);
    const audit = logAuditEvent({
      examId: exam.id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'SUSPICIOUS_TEXT_BURST',
      details: `Rapid text jump detected: +${wordDelta} words in ${elapsedSec.toFixed(1)}s on question ${update.questionId.slice(0, 8)}.`,
    });
    emitAuditEntry(exam.id, audit);
    broadcastAttemptUpdate(exam, attempt.id);
  }

  // 5. Persist answer & auto-grade MCQ
  const saved = upsertAnswer({
    attemptId: attempt.id,
    questionId: update.questionId,
    answerText: update.answerText,
    clientUpdatedAt: update.clientUpdatedAt,
    revision: update.revision || 1,
  });
  autoGradeMcqIfApplicable(exam.id, attempt.id, update.questionId, update.answerText);

  io.to(`examiner:exam:${exam.id}`).emit('dashboard:answer_updated', {
    exam_id: exam.id,
    attempt_id: attempt.id,
    answer: saved,
    server_time_utc: nowUtcIso(),
  });

  return { ok: true, saved };
}

// ---------------------------------------------------------------------------
// Public Health & SEB Quit Endpoints
// ---------------------------------------------------------------------------

app.get('/health', (_req, res) => {
  res.json({ ok: true, server_time_utc: nowUtcIso() });
});

app.get('/seb-quit', (_req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Safe Exam Browser Exit</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding-top: 15vh;">
  <h1>Exam Session Closed</h1>
  <p>Safe Exam Browser may now exit safely.</p>
</body>
</html>`);
});

// ---------------------------------------------------------------------------
// Examiner Routes
// ---------------------------------------------------------------------------

app.post('/api/examiner/login', (req, res) => {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`examiner_login:${ip}`, 10, 60_000);
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many login attempts. Retry in ${rl.retryAfterSec}s.` });
    return;
  }

  const { passcode } = req.body as { passcode?: string };
  if (!passcode || passcode !== EXAMINER_PASSCODE) {
    res.status(401).json({ error: 'Invalid examiner passcode.' });
    return;
  }
  const token = createExaminerToken();
  res.json({ token, server_time_utc: nowUtcIso() });
});

app.get('/api/examiner/exams', requireExaminer, (_req, res) => {
  const nowMs = Date.now();
  const exams = getAllExams().map((exam) => {
    const attempts = getAttemptsForExam(exam.id);
    const questionCount = getQuestionsForExam(exam.id).length;
    const breakRequests = attempts.filter((a) => a.status === 'BREAK_REQUESTED').length;
    const reentryRequests = attempts.filter((a) => a.status === 'REENTRY_PENDING').length;
    const paperReturnRequests = attempts.filter(
      (a) => a.status === 'SWITCHED_TO_PAPER' && a.paper_return_requested === 1
    ).length;
    const offlineActive = attempts.filter(
      (a) => a.is_online === 0 && a.status !== 'SUBMITTED' && a.status !== 'SWITCHED_TO_PAPER'
    ).length;

    return {
      ...exam,
      allowed_student_ids: JSON.parse(exam.allowed_student_ids || '[]') as string[],
      shuffle_questions: exam.shuffle_questions === 1,
      seb_required: exam.seb_required === 1,
      manual_start: exam.manual_start === 1,
      is_started: exam.is_started === 1,
      duration_minutes: exam.duration_minutes,
      is_unlocked: isExamUnlocked(exam, nowMs),
      question_count: questionCount,
      student_count: attempts.length,
      online_count: attempts.filter((a) => a.is_online === 1).length,
      alert_count: breakRequests + reentryRequests + paperReturnRequests + offlineActive,
      break_requests: breakRequests,
      reentry_requests: reentryRequests,
      paper_return_requests: paperReturnRequests,
      offline_count: offlineActive,
    };
  });

  res.json({ exams, server_time_utc: nowUtcIso() });
});

app.get('/api/examiner/exams/:examId/dashboard', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const nowMs = Date.now();
  const questions = getQuestionsForExam(exam.id).map((q) => ({
    ...q,
    options: JSON.parse(q.options_json || '[]') as string[],
  }));

  const attempts = getAttemptsForExam(exam.id).map((a) => enrichAttempt(exam, a, nowMs));
  const answersByAttempt: Record<string, ReturnType<typeof getAnswersForAttempt>> = {};
  const gradesByAttempt: Record<string, ReturnType<typeof getGradesForAttempt>> = {};

  for (const a of attempts) {
    answersByAttempt[a.id] = getAnswersForAttempt(a.id);
    gradesByAttempt[a.id] = getGradesForAttempt(a.id);
  }

  const auditLogs = getAuditLogsForExam(exam.id, 300);
  const auditVerification = verifyAuditChainForExam(exam.id);

  res.json({
    exam: {
      ...exam,
      allowed_student_ids: JSON.parse(exam.allowed_student_ids || '[]') as string[],
      shuffle_questions: exam.shuffle_questions === 1,
      seb_required: exam.seb_required === 1,
      manual_start: exam.manual_start === 1,
      is_started: exam.is_started === 1,
      duration_minutes: exam.duration_minutes,
      is_unlocked: isExamUnlocked(exam, nowMs),
    },
    questions,
    attempts,
    answersByAttempt,
    gradesByAttempt,
    auditLogs,
    auditVerification,
    server_time_utc: nowUtcIso(),
  });
});

app.post('/api/examiner/parse-upload', requireExaminer, memoryUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded.' });
      return;
    }
    const ext = path.extname(req.file.originalname).toLowerCase();
    let questions;
    if (ext === '.docx') {
      questions = await parseQuestionsFromDocx(req.file.buffer);
    } else if (ext === '.csv') {
      questions = parseQuestionsFromCsv(req.file.buffer.toString('utf8'));
    } else {
      questions = parseQuestionsFromPlainText(req.file.buffer.toString('utf8'));
    }
    res.json({ questions });
  } catch (err) {
    res.status(400).json({ error: `Failed to parse uploaded file: ${(err as Error).message}` });
  }
});

app.post('/api/examiner/upload-pdf', requireExaminer, pdfUpload.single('pdf'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: 'No PDF uploaded.' });
    return;
  }
  res.json({ pdf_url: `/uploads/${req.file.filename}` });
});

app.post('/api/examiner/exams', requireExaminer, (req, res) => {
  try {
    const body = req.body as {
      title?: string;
      course_code?: string;
      quiz_code?: string;
      question_mode?: 'STRUCTURED' | 'PDF_SPLIT';
      pdf_url?: string | null;
      pdf_answer_boxes?: number;
      start_time_utc?: string;
      end_time_utc?: string;
      allowed_student_ids?: string[];
      shuffle_questions?: boolean;
      seb_required?: boolean;
      seb_config_key_hash?: string | null;
      room_pin?: string | null;
      manual_start?: boolean;
      duration_minutes?: number;
      questions?: Array<{
        prompt: string;
        question_type: 'ESSAY' | 'SHORT_ANSWER' | 'MCQ';
        options?: string[];
        correct_option?: string | null;
        marks: number;
      }>;
    };

    const manualStart = Boolean(body.manual_start);
    const durationMinutes = Math.max(1, Math.round(Number(body.duration_minutes) || 90));
    const nowMs = Date.now();
    const startUtc = manualStart
      ? new Date(nowMs).toISOString()
      : body.start_time_utc || '';
    const endUtc = manualStart
      ? new Date(nowMs + durationMinutes * 60_000).toISOString()
      : body.end_time_utc || '';

    if (!body.title || !body.quiz_code || (!manualStart && (!startUtc || !endUtc))) {
      res.status(400).json({ error: 'Title, Quiz Code, Start Time, and End Time are required.' });
      return;
    }

    if (!manualStart && Date.parse(endUtc) <= Date.parse(startUtc)) {
      res.status(400).json({ error: 'End time must be after start time.' });
      return;
    }

    if (getExamByQuizCode(body.quiz_code)) {
      res.status(409).json({ error: `Quiz Code "${body.quiz_code.toUpperCase()}" already exists.` });
      return;
    }

    const mode = body.question_mode === 'PDF_SPLIT' ? 'PDF_SPLIT' : 'STRUCTURED';
    let finalQuestions = body.questions ?? [];

    if (mode === 'PDF_SPLIT' && finalQuestions.length === 0) {
      const boxCount = Math.max(1, Math.min(50, Number(body.pdf_answer_boxes) || 5));
      finalQuestions = Array.from({ length: boxCount }, (_, i) => ({
        prompt: `Response for Question ${i + 1} (refer to Exam PDF)`,
        question_type: 'ESSAY' as const,
        marks: 10,
      }));
    }

    if (finalQuestions.length === 0) {
      res.status(400).json({ error: 'At least one question is required.' });
      return;
    }

    const created = createExamWithQuestions({
      title: body.title,
      course_code: body.course_code || 'GENERAL',
      quiz_code: body.quiz_code,
      question_mode: mode,
      pdf_url: body.pdf_url ?? null,
      start_time_utc: startUtc,
      end_time_utc: endUtc,
      allowed_student_ids: body.allowed_student_ids ?? [],
      shuffle_questions: Boolean(body.shuffle_questions),
      seb_required: Boolean(body.seb_required),
      seb_config_key_hash: body.seb_config_key_hash ?? null,
      room_pin: body.room_pin ?? null,
      manual_start: manualStart,
      duration_minutes: durationMinutes,
      questions: finalQuestions,
    });

    if (isExamUnlocked(created)) {
      unlockedExams.add(created.id);
    }

    res.status(201).json({ exam: created });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

app.patch('/api/examiner/exams/:examId/settings', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const { seb_required, seb_config_key_hash, end_time_utc, shuffle_questions } = req.body as {
    seb_required?: boolean;
    seb_config_key_hash?: string | null;
    end_time_utc?: string;
    shuffle_questions?: boolean;
  };

  const nextSebReq = typeof seb_required === 'boolean' ? (seb_required ? 1 : 0) : exam.seb_required;
  const nextSebHash =
    seb_config_key_hash !== undefined ? seb_config_key_hash?.trim() || null : exam.seb_config_key_hash;
  const nextEndUtc = end_time_utc ? new Date(end_time_utc).toISOString() : exam.end_time_utc;
  const nextShuffle =
    typeof shuffle_questions === 'boolean' ? (shuffle_questions ? 1 : 0) : exam.shuffle_questions;

  db.prepare(
    `UPDATE exams SET seb_required = ?, seb_config_key_hash = ?, end_time_utc = ?, shuffle_questions = ? WHERE id = ?`
  ).run(nextSebReq, nextSebHash, nextEndUtc, nextShuffle, exam.id);

  const audit = logAuditEvent({
    examId: exam.id,
    eventType: 'EXAM_SETTINGS_UPDATED',
    details: `SEB Required=${nextSebReq === 1}, Shuffle=${nextShuffle === 1}, EndTime=${nextEndUtc}`,
  });
  emitAuditEntry(exam.id, audit);

  const updatedExam = getExamById(exam.id)!;
  for (const attempt of getAttemptsForExam(exam.id)) {
    broadcastAttemptUpdate(updatedExam, attempt.id);
  }

  res.json({ exam: updatedExam });
});

// Generate / Rotate / Clear Live Whiteboard Classroom PIN
app.post('/api/examiner/exams/:examId/room-pin', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const { action, pin } = req.body as { action?: 'generate' | 'set' | 'clear'; pin?: string };
  let nextPin: string | null = null;
  if (action === 'generate') {
    nextPin = String(crypto.randomInt(1000, 10000));
  } else if (action === 'set' && pin?.trim()) {
    nextPin = pin.trim().toUpperCase();
  }

  db.prepare(`UPDATE exams SET room_pin = ? WHERE id = ?`).run(nextPin, exam.id);
  const audit = logAuditEvent({
    examId: exam.id,
    eventType: 'ROOM_PIN_UPDATED',
    details: nextPin
      ? `Whiteboard Classroom PIN activated/rotated (${nextPin}).`
      : 'Whiteboard Classroom PIN cleared.',
  });
  emitAuditEntry(exam.id, audit);

  res.json({ room_pin: nextPin });
});

// Live Time Extension (+minutes for whole class OR specific student)
app.post('/api/examiner/exams/:examId/extend-time', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const { minutes, attemptId } = req.body as { minutes?: number; attemptId?: string };
  const addSeconds = Math.round((Number(minutes) || 0) * 60);
  if (addSeconds === 0) {
    res.status(400).json({ error: 'Non-zero minutes value required.' });
    return;
  }

  if (attemptId) {
    const attempt = getAttemptById(attemptId);
    if (!attempt || attempt.exam_id !== exam.id) {
      res.status(404).json({ error: 'Student attempt not found.' });
      return;
    }
    db.prepare(`UPDATE attempts SET bonus_seconds = MAX(0, bonus_seconds + ?) WHERE id = ?`).run(
      addSeconds,
      attempt.id
    );
    const audit = logAuditEvent({
      examId: exam.id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'STUDENT_TIME_EXTENDED',
      details: `Examiner adjusted time for ${attempt.student_id} by ${minutes} minute(s).`,
    });
    emitAuditEntry(exam.id, audit);
    broadcastAttemptUpdate(exam, attempt.id);
    res.json({ ok: true });
    return;
  }

  const nextEndIso = new Date(Date.parse(exam.end_time_utc) + addSeconds * 1000).toISOString();
  db.prepare(`UPDATE exams SET end_time_utc = ? WHERE id = ?`).run(nextEndIso, exam.id);

  const audit = logAuditEvent({
    examId: exam.id,
    eventType: 'CLASS_TIME_EXTENDED',
    details: `Examiner adjusted global exam end time by ${minutes} minute(s) -> ${nextEndIso}.`,
  });
  emitAuditEntry(exam.id, audit);

  const updatedExam = getExamById(exam.id)!;
  for (const attempt of getAttemptsForExam(exam.id)) {
    broadcastAttemptUpdate(updatedExam, attempt.id);
  }
  res.json({ ok: true, end_time_utc: nextEndIso });
});

// Examiner Manual Start ("Start Exam Now")
app.post('/api/examiner/exams/:examId/start-now', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const nowMs = Date.now();
  const startIso = new Date(nowMs).toISOString();
  const durationMs = Math.max(1, exam.duration_minutes || 90) * 60_000;
  const endIso = new Date(nowMs + durationMs).toISOString();

  db.prepare(
    `UPDATE exams SET is_started = 1, start_time_utc = ?, end_time_utc = ? WHERE id = ?`
  ).run(startIso, endIso, exam.id);

  unlockedExams.add(exam.id);
  db.prepare(`UPDATE attempts SET status = 'ACTIVE' WHERE exam_id = ? AND status = 'WAITING'`).run(
    exam.id
  );

  const audit = logAuditEvent({
    examId: exam.id,
    eventType: 'EXAM_MANUALLY_STARTED',
    details: `Examiner started exam now (${exam.duration_minutes} minutes -> ends ${endIso}).`,
  });
  emitAuditEntry(exam.id, audit);

  io.to(`exam:${exam.id}`).emit('exam:unlocked', {
    exam_id: exam.id,
    server_time_utc: startIso,
  });

  const updatedExam = getExamById(exam.id)!;
  for (const attempt of getAttemptsForExam(exam.id)) {
    broadcastAttemptUpdate(updatedExam, attempt.id);
  }

  res.json({ ok: true, start_time_utc: startIso, end_time_utc: endIso });
});

// Examiner Manual End ("End Exam Now")
app.post('/api/examiner/exams/:examId/end-now', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const nowIso = nowUtcIso();
  db.prepare(`UPDATE exams SET is_started = 1, end_time_utc = ? WHERE id = ?`).run(nowIso, exam.id);

  const updatedExam = getExamById(exam.id)!;
  const attempts = getAttemptsForExam(exam.id);

  for (const attempt of attempts) {
    if (attempt.status === 'SUBMITTED' || attempt.status === 'SWITCHED_TO_PAPER') continue;
    db.prepare(
      `UPDATE attempts
       SET status = 'SUBMITTED', submitted_at_utc = ?, pause_started_at_utc = NULL
       WHERE id = ?`
    ).run(nowIso, attempt.id);

    io.to(`attempt:${attempt.id}`).emit('attempt:auto_submitted', {
      attempt_id: attempt.id,
      submitted_at_utc: nowIso,
    });
    broadcastAttemptUpdate(updatedExam, attempt.id);
  }

  const audit = logAuditEvent({
    examId: exam.id,
    eventType: 'EXAM_MANUALLY_ENDED',
    details: 'Examiner ended exam immediately and collected all active scripts.',
  });
  emitAuditEntry(exam.id, audit);

  res.json({ ok: true, end_time_utc: nowIso });
});

// Delete Draft / Synthetic Exam
app.delete('/api/examiner/exams/:examId', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }
  deleteExamById(exam.id);
  unlockedExams.delete(exam.id);
  res.json({ ok: true });
});

// One-Click Safe Exam Browser (.seb) Configuration File Generator
app.get('/api/examiner/exams/:examId/seb-config', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const origin =
    (req.query.origin as string | undefined)?.replace(/\/+$/, '') ||
    `${req.protocol}://${req.get('host')}`;
  const startUrl = `${origin}/?quiz=${encodeURIComponent(exam.quiz_code)}`;
  const quitUrl = `${origin}/seb-quit`;

  const { xml, configKeyHash } = generateSebConfigXml({
    startUrl,
    quitUrl,
    examTitle: exam.title,
    quitPassword: EXAMINER_PASSCODE,
  });

  if (req.query.applyHash === '1') {
    db.prepare(`UPDATE exams SET seb_config_key_hash = ? WHERE id = ?`).run(configKeyHash, exam.id);
    const audit = logAuditEvent({
      examId: exam.id,
      eventType: 'SEB_CONFIG_GENERATED',
      details: `Generated .seb file and bound ConfigKeyHash (${configKeyHash.slice(0, 12)}...).`,
    });
    emitAuditEntry(exam.id, audit);
  }

  res.setHeader('Content-Type', 'application/seb');
  res.setHeader('X-SEB-ConfigKeyHash', configKeyHash);
  res.setHeader('Content-Disposition', `attachment; filename="${exam.quiz_code}_lockdown.seb"`);
  res.send(xml);
});

// Cryptographic Audit Chain Verification & CSV Export
app.get('/api/examiner/exams/:examId/verify-audit', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }
  res.json(verifyAuditChainForExam(exam.id));
});

app.get('/api/examiner/exams/:examId/export-audit-csv', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const logs = getAuditLogsForExam(exam.id, 5000).reverse();
  const escapeCsv = (val: string | number | null) => {
    const str = val === null || val === undefined ? '' : String(val);
    return `"${str.replace(/"/g, '""')}"`;
  };

  const header = [
    'ID',
    'Server Timestamp (UTC)',
    'Student ID',
    'Event Type',
    'Details',
    'Previous SHA-256 Hash',
    'Entry SHA-256 Hash',
  ];

  const rows = logs.map((l) =>
    [
      l.id,
      l.created_at_utc,
      l.student_id || 'SYSTEM',
      l.event_type,
      l.details,
      l.prev_hash,
      l.entry_hash,
    ]
      .map(escapeCsv)
      .join(',')
  );

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${exam.quiz_code}_audit_chain.csv"`);
  res.send([header.map(escapeCsv).join(','), ...rows].join('\r\n'));
});

app.post('/api/examiner/grades', requireExaminer, (req, res) => {
  const { attemptId, questionId, awardedMarks, feedback } = req.body as {
    attemptId?: string;
    questionId?: string;
    awardedMarks?: number;
    feedback?: string;
  };
  if (!attemptId || !questionId || awardedMarks === undefined) {
    res.status(400).json({ error: 'attemptId, questionId, and awardedMarks are required.' });
    return;
  }
  const attempt = getAttemptById(attemptId);
  if (!attempt) {
    res.status(404).json({ error: 'Attempt not found.' });
    return;
  }
  const saved = upsertGrade({
    attemptId,
    questionId,
    awardedMarks: Number(awardedMarks) || 0,
    feedback: feedback || '',
  });
  res.json({ grade: saved });
});

app.get('/api/examiner/exams/:examId/export-csv', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const questions = getQuestionsForExam(exam.id);
  const maxScore = questions.reduce((acc, q) => acc + q.marks, 0);
  const attempts = getAttemptsForExam(exam.id);

  const header = [
    'Student ID',
    'Student Name',
    'Status',
    'Client IP',
    'Security Flags',
    'Questions Answered',
    'Paused Seconds',
    'Bonus Seconds',
    'Total Score',
    'Max Score',
    'Paper Switch Code',
    'Submitted At (UTC)',
  ];

  const escapeCsv = (val: string | number | null) => {
    const str = val === null || val === undefined ? '' : String(val);
    return `"${str.replace(/"/g, '""')}"`;
  };

  const rows = attempts.map((a) => {
    const answers = getAnswersForAttempt(a.id).filter((ans) => ans.answer_text.trim().length > 0);
    const grades = getGradesForAttempt(a.id);
    const totalScore = grades.reduce((acc, g) => acc + g.awarded_marks, 0);
    return [
      a.student_id,
      a.student_name,
      a.status,
      a.client_ip,
      a.security_flags,
      `${answers.length}/${questions.length}`,
      getTotalPausedSeconds(a),
      a.bonus_seconds,
      totalScore,
      maxScore,
      a.paper_verification_code || '',
      a.submitted_at_utc || a.paper_switched_at_utc || '',
    ]
      .map(escapeCsv)
      .join(',');
  });

  const csv = [header.map(escapeCsv).join(','), ...rows].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${exam.quiz_code}_gradebook.csv"`);
  res.send(csv);
});

app.get('/api/examiner/exams/:examId/export-scripts', requireExaminer, (req, res) => {
  const exam = getExamById(req.params.examId);
  if (!exam) {
    res.status(404).json({ error: 'Exam not found.' });
    return;
  }

  const filterAttemptId = (req.query.attemptId as string | undefined)?.trim();
  const questions = getQuestionsForExam(exam.id);
  const allAttempts = getAttemptsForExam(exam.id);
  const attempts = filterAttemptId
    ? allAttempts.filter((a) => a.id === filterAttemptId)
    : allAttempts;

  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const studentSections = attempts
    .map((a) => {
      const ansMap = new Map(getAnswersForAttempt(a.id).map((x) => [x.question_id, x]));
      const gradeMap = new Map(getGradesForAttempt(a.id).map((x) => [x.question_id, x]));
      const totalAwarded = Array.from(gradeMap.values()).reduce((sum, g) => sum + g.awarded_marks, 0);
      const maxMarks = questions.reduce((sum, q) => sum + q.marks, 0);

      const qBlocks = questions
        .map((q) => {
          const ans = ansMap.get(q.id);
          const gr = gradeMap.get(q.id);
          return `
            <div style="margin-bottom:16px; border:1px solid #ccc; padding:12px;">
              <div style="font-weight:bold; margin-bottom:6px;">
                Q${q.order_index} (${q.marks} marks) — ${esc(q.prompt)}
              </div>
              <div style="white-space:pre-wrap; background:#f9f9f9; padding:10px; border-left:3px solid #333; font-family:Georgia,serif;">${
                ans && ans.answer_text.trim() ? esc(ans.answer_text) : '<em>No digital response recorded.</em>'
              }</div>
              ${
                gr
                  ? `<div style="margin-top:6px; font-size:12px; color:#222;"><strong>Score:</strong> ${gr.awarded_marks}/${q.marks} ${
                      gr.feedback ? `| <strong>Feedback:</strong> ${esc(gr.feedback)}` : ''
                    }</div>`
                  : ''
              }
            </div>`;
        })
        .join('');

      return `
        <section style="page-break-after:always; margin-bottom:32px;">
          <h2 style="border-bottom:2px solid #111; padding-bottom:6px; margin-bottom:8px;">
            Student ID: ${esc(a.student_id)} — ${esc(a.student_name)}
          </h2>
          <p style="font-size:13px; color:#333; margin-top:0; line-height:1.5;">
            <strong>Exam:</strong> ${esc(exam.title)} (${esc(exam.quiz_code)}) &nbsp;|&nbsp;
            <strong>Status:</strong> ${esc(a.status)} &nbsp;|&nbsp;
            <strong>Paused:</strong> ${getTotalPausedSeconds(a)}s &nbsp;|&nbsp;
            <strong>Bonus:</strong> ${a.bonus_seconds}s<br/>
            <strong>Client IP:</strong> ${esc(a.client_ip)} &nbsp;|&nbsp;
            <strong>Security Flags:</strong> ${a.security_flags} &nbsp;|&nbsp;
            <strong>Total Graded Score:</strong> ${totalAwarded}/${maxMarks}
            ${
              a.paper_verification_code
                ? a.status === 'SWITCHED_TO_PAPER'
                  ? `<br/><strong>Switched to Paper At:</strong> ${esc(
                      a.paper_switched_at_utc || ''
                    )} (Code: ${esc(a.paper_verification_code)})`
                  : `<br/><strong>Includes Partial Paper Segment:</strong> Code ${esc(
                      a.paper_verification_code
                    )} (Later resumed on PC by examiner)`
                : ''
            }
          </p>
          ${qBlocks}
        </section>`;
    })
    .join('');

  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${esc(exam.quiz_code)} — Student Exam Scripts</title>
</head>
<body style="font-family: Arial, sans-serif; max-width: 860px; margin: 24px auto; color: #111;">
  <div style="margin-bottom:20px; padding:10px; background:#f2f2f2; border:1px solid #bbb; display:flex; justify-content:space-between; align-items:center;">
    <div><strong>${esc(exam.title)} (${esc(exam.quiz_code)})</strong> — ${attempts.length} Script(s)</div>
    <button onclick="window.print()" style="padding:6px 14px; cursor:pointer; font-weight:bold;">Print / Save as PDF</button>
  </div>
  ${studentSections || '<p>No student submissions found.</p>'}
</body>
</html>`);
});

// ---------------------------------------------------------------------------
// Student Authentication & Session Routes
// ---------------------------------------------------------------------------

app.post('/api/student/login', (req, res) => {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`student_login:${ip}`, 25, 60_000);
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many sign-in attempts. Please wait ${rl.retryAfterSec}s.` });
    return;
  }

  const { studentId, studentName, quizCode, roomPin, existingSessionToken } = req.body as {
    studentId?: string;
    studentName?: string;
    quizCode?: string;
    roomPin?: string;
    existingSessionToken?: string;
  };

  if (!studentId?.trim() || !quizCode?.trim()) {
    res.status(400).json({ error: 'Student ID and Quiz Code are required.' });
    return;
  }

  const exam = getExamByQuizCode(quizCode);
  if (!exam) {
    res.status(404).json({ error: 'Invalid Quiz Code. Please check with your examiner.' });
    return;
  }

  const sebCheck = verifySebRequest(req, exam);
  if (!sebCheck.ok) {
    const audit = logAuditEvent({
      examId: exam.id,
      studentId: studentId.trim(),
      eventType: 'SEB_BLOCKED',
      details: `${sebCheck.reason || 'Non-SEB browser blocked.'} (IP: ${ip})`,
    });
    emitAuditEntry(exam.id, audit);
    res.status(403).json({ error: sebCheck.reason, seb_blocked: true });
    return;
  }

  // Enforce Live Whiteboard Classroom PIN if enabled on this exam
  if (exam.room_pin && exam.room_pin.trim().length > 0) {
    if (!roomPin || roomPin.trim().toUpperCase() !== exam.room_pin.trim().toUpperCase()) {
      const audit = logAuditEvent({
        examId: exam.id,
        studentId: studentId.trim(),
        eventType: 'ROOM_PIN_FAILED',
        details: `Missing or incorrect Whiteboard Classroom PIN from IP ${ip}.`,
      });
      emitAuditEntry(exam.id, audit);
      res.status(403).json({
        error: 'This exam requires the 4-digit Classroom Whiteboard PIN written in the exam room.',
        room_pin_required: true,
      });
      return;
    }
  }

  const allowedIds = JSON.parse(exam.allowed_student_ids || '[]') as string[];
  if (
    allowedIds.length > 0 &&
    !allowedIds.some((id) => id.trim().toUpperCase() === studentId.trim().toUpperCase())
  ) {
    res.status(403).json({ error: 'Your Student ID is not on the roster for this Quiz Code.' });
    return;
  }

  const nowMs = Date.now();
  const normalizedStudentId = studentId.trim().toUpperCase();
  const displayName = studentName?.trim() || normalizedStudentId;
  const existing = getAttemptByExamAndStudent(exam.id, normalizedStudentId);

  if (!existing) {
    if ((exam.manual_start === 0 || exam.is_started === 1) && nowMs >= Date.parse(exam.end_time_utc)) {
      res.status(403).json({ error: 'This examination has already ended.' });
      return;
    }

    const attemptId = crypto.randomUUID();
    const sessionToken = crypto.randomBytes(24).toString('hex');
    const initialStatus = isExamUnlocked(exam, nowMs) ? 'ACTIVE' : 'WAITING';

    db.prepare(
      `INSERT INTO attempts (
        id, exam_id, student_id, student_name, session_token, status, is_online, client_ip, last_seen_utc
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(
      attemptId,
      exam.id,
      normalizedStudentId,
      displayName,
      sessionToken,
      initialStatus,
      ip,
      nowUtcIso()
    );

    const audit = logAuditEvent({
      examId: exam.id,
      attemptId,
      studentId: normalizedStudentId,
      eventType: 'STUDENT_LOGIN',
      details: `Initial login (${initialStatus}) from IP ${ip}.`,
    });
    emitAuditEntry(exam.id, audit);

    const attempt = getAttemptById(attemptId)!;
    broadcastAttemptUpdate(exam, attemptId);

    res.json({
      attemptId,
      sessionToken,
      reentryPending: false,
      attempt: enrichAttempt(exam, attempt, nowMs),
      server_time_utc: nowUtcIso(),
    });
    return;
  }

  // Same device/browser session resuming seamlessly
  if (existingSessionToken && existingSessionToken === existing.session_token) {
    db.prepare(
      `UPDATE attempts SET is_online = 1, went_offline_at_utc = NULL, client_ip = ?, last_seen_utc = ? WHERE id = ?`
    ).run(ip, nowUtcIso(), existing.id);

    const audit = logAuditEvent({
      examId: exam.id,
      attemptId: existing.id,
      studentId: existing.student_id,
      eventType: 'STUDENT_SESSION_RESUMED',
      details: `Resumed with matching session token (status=${existing.status}, IP=${ip}).`,
    });
    emitAuditEntry(exam.id, audit);

    const refreshed = getAttemptById(existing.id)!;
    broadcastAttemptUpdate(exam, existing.id);
    res.json({
      attemptId: existing.id,
      sessionToken: existing.session_token,
      reentryPending: existing.status === 'REENTRY_PENDING',
      attempt: enrichAttempt(exam, refreshed, nowMs),
      server_time_utc: nowUtcIso(),
    });
    return;
  }

  if (existing.status === 'SUBMITTED') {
    res.status(403).json({
      error: `Attempt for ${existing.student_id} has already been submitted.`,
    });
    return;
  }

  if (existing.status === 'SWITCHED_TO_PAPER') {
    const pendingToken = crypto.randomBytes(24).toString('hex');
    pendingReentryTokens.set(existing.id, pendingToken);

    db.prepare(
      `UPDATE attempts SET paper_return_requested = 1, client_ip = ?, last_seen_utc = ? WHERE id = ?`
    ).run(ip, nowUtcIso(), existing.id);

    const audit = logAuditEvent({
      examId: exam.id,
      attemptId: existing.id,
      studentId: existing.student_id,
      eventType: 'PAPER_RETURN_REQUESTED',
      details: `Student signed back in after switching to paper (IP: ${ip}); awaiting examiner decision to resume on PC.`,
    });
    emitAuditEntry(exam.id, audit);

    const updated = getAttemptById(existing.id)!;
    broadcastAttemptUpdate(exam, existing.id);

    res.json({
      attemptId: existing.id,
      sessionToken: pendingToken,
      reentryPending: true,
      attempt: enrichAttempt(exam, updated, nowMs),
      server_time_utc: nowUtcIso(),
    });
    return;
  }

  // Single-session lock: hold second/restarted login for Examiner Re-Entry Approval
  const pendingToken = crypto.randomBytes(24).toString('hex');
  pendingReentryTokens.set(existing.id, pendingToken);

  db.prepare(
    `UPDATE attempts SET status = 'REENTRY_PENDING', client_ip = ?, last_seen_utc = ? WHERE id = ?`
  ).run(ip, nowUtcIso(), existing.id);

  const audit = logAuditEvent({
    examId: exam.id,
    attemptId: existing.id,
    studentId: existing.student_id,
    eventType: 'REENTRY_REQUESTED',
    details: `Second login or post-crash login from IP ${ip} held pending examiner re-entry approval.`,
  });
  emitAuditEntry(exam.id, audit);

  const updated = getAttemptById(existing.id)!;
  broadcastAttemptUpdate(exam, existing.id);

  res.json({
    attemptId: existing.id,
    sessionToken: pendingToken,
    reentryPending: true,
    attempt: enrichAttempt(exam, updated, nowMs),
    server_time_utc: nowUtcIso(),
  });
});

app.get('/api/student/session/:attemptId', (req, res) => {
  const attempt = getAttemptById(req.params.attemptId);
  if (!attempt) {
    res.status(404).json({ error: 'Session not found.' });
    return;
  }

  const exam = getExamById(attempt.exam_id)!;
  const sebCheck = verifySebRequest(req, exam);
  if (!sebCheck.ok) {
    res.status(403).json({ error: sebCheck.reason, seb_blocked: true });
    return;
  }

  const token = req.header('x-student-token') || '';
  const pendingToken = pendingReentryTokens.get(attempt.id);

  if (token !== attempt.session_token && token !== pendingToken) {
    res.status(401).json({ error: 'Session token invalid or superseded.' });
    return;
  }

  const isPendingCaller = token === pendingToken && token !== attempt.session_token;
  const nowMs = Date.now();
  const unlocked = isExamUnlocked(exam, nowMs) && !isPendingCaller && attempt.status !== 'WAITING';

  if (isExamUnlocked(exam, nowMs) && attempt.status === 'WAITING' && !isPendingCaller) {
    db.prepare(`UPDATE attempts SET status = 'ACTIVE' WHERE id = ?`).run(attempt.id);
    attempt.status = 'ACTIVE';
  }

  const questions =
    unlocked || attempt.status === 'ACTIVE'
      ? sanitizeQuestionsForStudent(exam, attempt, getQuestionsForExam(exam.id))
      : [];

  const answers = isPendingCaller ? [] : getAnswersForAttempt(attempt.id);

  res.json({
    exam: {
      id: exam.id,
      title: exam.title,
      course_code: exam.course_code,
      quiz_code: exam.quiz_code,
      question_mode: exam.question_mode,
      pdf_url: unlocked ? exam.pdf_url : null,
      start_time_utc: exam.start_time_utc,
      end_time_utc: exam.end_time_utc,
      seb_required: exam.seb_required === 1,
      manual_start: exam.manual_start === 1,
      is_started: exam.is_started === 1,
      duration_minutes: exam.duration_minutes,
    },
    attempt: enrichAttempt(exam, attempt, nowMs),
    reentryPending: isPendingCaller || attempt.status === 'REENTRY_PENDING',
    questions: isPendingCaller ? [] : questions,
    answers,
    server_time_utc: nowUtcIso(),
  });
});

// HTTP fallback for offline answer flush (also SEB-checked + signature-checked)
app.post('/api/student/sync', (req, res) => {
  const token = req.header('x-student-token') || '';
  const { attemptId, updates } = req.body as {
    attemptId?: string;
    updates?: Array<{
      questionId: string;
      answerText: string;
      clientUpdatedAt: string;
      revision: number;
      signature?: string;
    }>;
  };

  if (!attemptId || !Array.isArray(updates)) {
    res.status(400).json({ error: 'attemptId and updates array required.' });
    return;
  }

  const attempt = getAttemptById(attemptId);
  if (!attempt || attempt.session_token !== token) {
    res.status(401).json({ error: 'Unauthorized attempt token.' });
    return;
  }

  const exam = getExamById(attempt.exam_id)!;
  const sebCheck = verifySebRequest(req, exam);
  if (!sebCheck.ok) {
    res.status(403).json({ error: sebCheck.reason, seb_blocked: true });
    return;
  }

  const nowMs = Date.now();
  if (!isExamUnlocked(exam, nowMs)) {
    res.status(403).json({ error: 'Exam has not started yet.' });
    return;
  }

  const savedRows = [];
  for (const u of updates) {
    const result = processStudentAnswerUpdate({ exam, attempt, update: u, nowMs });
    if (result.ok && result.saved) {
      savedRows.push(result.saved);
    } else if (result.error) {
      res.status(403).json({ error: result.error });
      return;
    }
  }

  db.prepare(
    `UPDATE attempts SET is_online = 1, went_offline_at_utc = NULL, last_seen_utc = ? WHERE id = ?`
  ).run(nowUtcIso(), attempt.id);

  res.json({ ok: true, savedCount: savedRows.length, server_time_utc: nowUtcIso() });
});

// ---------------------------------------------------------------------------
// Real-Time Socket.IO Engine
// ---------------------------------------------------------------------------

io.on('connection', (socket) => {
  socket.on('examiner:join', ({ token, examId }: { token?: string; examId?: string }) => {
    if (!verifyExaminerToken(token)) {
      socket.emit('auth:error', { message: 'Invalid or expired examiner token.' });
      return;
    }
    socket.data.isExaminer = true;
    socket.join('examiners');
    if (examId) {
      for (const room of socket.rooms) {
        if (room.startsWith('examiner:exam:')) socket.leave(room);
      }
      socket.join(`examiner:exam:${examId}`);
    }
    socket.emit('clock:sync', { server_time_utc: nowUtcIso() });
  });

  socket.on('student:join', ({ attemptId, token }: { attemptId?: string; token?: string }) => {
    if (!attemptId || !token) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt) return;

    const exam = getExamById(attempt.exam_id)!;
    // End-to-end SEB check on WebSocket handshake headers when SEB is required
    const sebCheck = verifySebHeaders({
      exam,
      configKeyHeader: socket.handshake.headers['x-safeexambrowser-configkeyhash'] as
        | string
        | undefined,
      userAgent: socket.handshake.headers['user-agent'] as string | undefined,
    });
    if (!sebCheck.ok) {
      socket.emit('auth:error', { message: sebCheck.reason || 'SEB required.' });
      socket.disconnect(true);
      return;
    }

    const pendingToken = pendingReentryTokens.get(attempt.id);
    if (token !== attempt.session_token && token !== pendingToken) {
      socket.emit('auth:error', { message: 'Session superseded or invalid.' });
      return;
    }

    socket.data.attemptId = attempt.id;
    socket.data.studentToken = token;
    socket.join(`attempt:${attempt.id}`);
    socket.join(`exam:${attempt.exam_id}`);

    if (token === attempt.session_token) {
      activeSocketToAttempt.set(socket.id, attempt.id);
      db.prepare(
        `UPDATE attempts SET is_online = 1, went_offline_at_utc = NULL, last_seen_utc = ? WHERE id = ?`
      ).run(nowUtcIso(), attempt.id);
      broadcastAttemptUpdate(exam, attempt.id);
    }

    socket.emit('clock:sync', { server_time_utc: nowUtcIso() });
  });

  socket.on('student:heartbeat', () => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || socket.data.studentToken !== attempt.session_token) return;

    db.prepare(
      `UPDATE attempts SET is_online = 1, went_offline_at_utc = NULL, last_seen_utc = ? WHERE id = ?`
    ).run(nowUtcIso(), attempt.id);
    socket.emit('clock:sync', { server_time_utc: nowUtcIso() });
  });

  socket.on(
    'answer:sync',
    (
      payload: {
        attemptId: string;
        updates: Array<{
          questionId: string;
          answerText: string;
          clientUpdatedAt: string;
          revision: number;
          signature?: string;
        }>;
      },
      ack?: (resp: { ok: boolean; syncedQuestionIds?: string[]; error?: string }) => void
    ) => {
      const attempt = getAttemptById(payload?.attemptId);
      if (!attempt || socket.data.studentToken !== attempt.session_token) {
        ack?.({ ok: false, error: 'Unauthorized student session.' });
        return;
      }

      const exam = getExamById(attempt.exam_id)!;
      const nowMs = Date.now();
      if (!isExamUnlocked(exam, nowMs)) {
        ack?.({ ok: false, error: 'Exam has not started yet.' });
        return;
      }

      const syncedIds: string[] = [];
      for (const u of payload.updates || []) {
        const res = processStudentAnswerUpdate({ exam, attempt, update: u, nowMs });
        if (!res.ok) {
          ack?.({ ok: false, error: res.error });
          return;
        }
        syncedIds.push(u.questionId);
      }

      db.prepare(
        `UPDATE attempts SET last_seen_utc = ?, is_online = 1, went_offline_at_utc = NULL WHERE id = ?`
      ).run(nowUtcIso(), attempt.id);

      ack?.({ ok: true, syncedQuestionIds: syncedIds });
    }
  );

  socket.on('student:request_break', ({ reason }: { reason?: string }) => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || socket.data.studentToken !== attempt.session_token) return;
    if (attempt.status !== 'ACTIVE') return;

    db.prepare(`UPDATE attempts SET status = 'BREAK_REQUESTED' WHERE id = ?`).run(attempt.id);
    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'BREAK_REQUESTED',
      details: reason?.trim() || 'Student requested break (e.g., bathroom).',
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
    io.to('examiners').emit('examiners:urgent_alert', {
      exam_id: exam.id,
      quiz_code: exam.quiz_code,
      student_id: attempt.student_id,
      type: 'BREAK_REQUESTED',
      message: `${attempt.student_id} (${exam.quiz_code}) requested a break.`,
    });
  });

  socket.on('student:switch_to_paper', (payload?: { reason?: string }, ack?: (r: unknown) => void) => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || socket.data.studentToken !== attempt.session_token) return;
    if (attempt.status === 'SUBMITTED' || attempt.status === 'SWITCHED_TO_PAPER') return;

    const freezeTime = nowUtcIso();
    const code =
      attempt.paper_verification_code ||
      generatePaperVerificationCode(attempt.id, attempt.student_id, freezeTime);

    db.prepare(
      `UPDATE attempts
       SET status = 'SWITCHED_TO_PAPER',
           paper_switched_at_utc = ?,
           paper_verification_code = ?,
           paper_return_requested = 0
       WHERE id = ?`
    ).run(freezeTime, code, attempt.id);

    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'SWITCHED_TO_PAPER',
      details: `Student switched to paper (${code}). ${payload?.reason || ''}`.trim(),
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
    ack?.({ ok: true, paper_verification_code: code, paper_switched_at_utc: freezeTime });
  });

  socket.on('student:request_return_to_pc', ({ reason }: { reason?: string } = {}) => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || attempt.status !== 'SWITCHED_TO_PAPER') return;

    const pendingToken = pendingReentryTokens.get(attempt.id);
    if (socket.data.studentToken !== attempt.session_token && socket.data.studentToken !== pendingToken) {
      return;
    }

    db.prepare(`UPDATE attempts SET paper_return_requested = 1, last_seen_utc = ? WHERE id = ?`).run(
      nowUtcIso(),
      attempt.id
    );

    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'PAPER_RETURN_REQUESTED',
      details: reason?.trim() || 'Student requested examiner permission to switch back from paper to PC.',
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
    io.to('examiners').emit('examiners:urgent_alert', {
      exam_id: exam.id,
      quiz_code: exam.quiz_code,
      student_id: attempt.student_id,
      type: 'PAPER_RETURN_REQUESTED',
      message: `${attempt.student_id} (${exam.quiz_code}) requested to return from paper to PC.`,
    });
  });

  socket.on('student:cancel_return_to_pc', () => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || attempt.status !== 'SWITCHED_TO_PAPER') return;

    const pendingToken = pendingReentryTokens.get(attempt.id);
    if (socket.data.studentToken !== attempt.session_token && socket.data.studentToken !== pendingToken) {
      return;
    }

    db.prepare(`UPDATE attempts SET paper_return_requested = 0, last_seen_utc = ? WHERE id = ?`).run(
      nowUtcIso(),
      attempt.id
    );

    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'PAPER_RETURN_CANCELLED',
      details: 'Student cancelled Return-to-PC request to stay on paper / exit SEB.',
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
  });

  socket.on('student:submit', (_payload: unknown, ack?: (r: { ok: boolean }) => void) => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || socket.data.studentToken !== attempt.session_token) return;
    if (attempt.status === 'SUBMITTED') {
      ack?.({ ok: true });
      return;
    }

    const submittedAt = nowUtcIso();
    db.prepare(`UPDATE attempts SET status = 'SUBMITTED', submitted_at_utc = ? WHERE id = ?`).run(
      submittedAt,
      attempt.id
    );

    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'STUDENT_SUBMITTED',
      details: 'Student submitted exam voluntarily.',
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
    ack?.({ ok: true });
  });

  socket.on('student:focus_event', ({ type, details }: { type?: string; details?: string }) => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || socket.data.studentToken !== attempt.session_token) return;
    if (attempt.status !== 'ACTIVE') return;

    const eventType = type || 'WINDOW_FOCUS_LOST';
    incrementSecurityFlags(attempt.id);
    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType,
      details: details || 'Student window lost focus or attempted restricted action.',
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
  });

  // --- Examiner Real-Time Controls ---

  socket.on(
    'examiner:approve_break',
    ({
      attemptId,
      pauseTimer,
      allowClose,
    }: {
      attemptId: string;
      pauseTimer: boolean;
      allowClose?: boolean;
    }) => {
      if (!socket.data.isExaminer) return;
      const attempt = getAttemptById(attemptId);
      if (!attempt) return;

      const nowIso = nowUtcIso();
      db.prepare(
        `UPDATE attempts
         SET status = 'ON_BREAK',
             break_paused_timer = ?,
             break_allow_close = ?,
             pause_started_at_utc = ?
         WHERE id = ?`
      ).run(pauseTimer ? 1 : 0, allowClose ? 1 : 0, pauseTimer ? nowIso : null, attempt.id);

      const audit = logAuditEvent({
        examId: attempt.exam_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        eventType: 'BREAK_APPROVED',
        details: `Examiner approved break (${pauseTimer ? 'Timer PAUSED' : 'Timer RUNNING'}${
          allowClose ? ', Window Exit Allowed' : ', Screen Privacy-Locked'
        }).`,
      });
      emitAuditEntry(attempt.exam_id, audit);

      const exam = getExamById(attempt.exam_id)!;
      broadcastAttemptUpdate(exam, attempt.id);
    }
  );

  socket.on('examiner:end_break', ({ attemptId }: { attemptId: string }) => {
    if (!socket.data.isExaminer) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || attempt.status !== 'ON_BREAK') return;

    const totalPaused = getTotalPausedSeconds(attempt, Date.now());
    db.prepare(
      `UPDATE attempts
       SET status = 'ACTIVE',
           paused_seconds = ?,
           pause_started_at_utc = NULL,
           break_paused_timer = 0,
           break_allow_close = 0
       WHERE id = ?`
    ).run(totalPaused, attempt.id);

    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'BREAK_ENDED',
      details: `Examiner resumed exam (cumulative paused time: ${totalPaused}s).`,
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
  });

  socket.on(
    'examiner:approve_reentry',
    ({ attemptId, bonusSeconds = 0 }: { attemptId: string; bonusSeconds?: number }) => {
      if (!socket.data.isExaminer) return;
      const attempt = getAttemptById(attemptId);
      if (!attempt) return;

      const promotedToken = pendingReentryTokens.get(attempt.id) || attempt.session_token;
      pendingReentryTokens.delete(attempt.id);

      const exam = getExamById(attempt.exam_id)!;
      const nextStatus = isExamUnlocked(exam) ? 'ACTIVE' : 'WAITING';
      const addedBonus = Math.max(0, Math.floor(Number(bonusSeconds) || 0));

      db.prepare(
        `UPDATE attempts
         SET session_token = ?,
             status = ?,
             bonus_seconds = bonus_seconds + ?,
             is_online = 1,
             went_offline_at_utc = NULL,
             last_seen_utc = ?
         WHERE id = ?`
      ).run(promotedToken, nextStatus, addedBonus, nowUtcIso(), attempt.id);

      const audit = logAuditEvent({
        examId: attempt.exam_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        eventType: 'REENTRY_APPROVED',
        details: `Examiner approved re-entry (+${addedBonus}s compensation).`,
      });
      emitAuditEntry(attempt.exam_id, audit);

      io.to(`attempt:${attempt.id}`).emit('reentry:approved', {
        sessionToken: promotedToken,
        server_time_utc: nowUtcIso(),
      });
      broadcastAttemptUpdate(exam, attempt.id);
    }
  );

  socket.on('examiner:mark_paper_switch', ({ attemptId }: { attemptId: string }) => {
    if (!socket.data.isExaminer) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || attempt.status === 'SUBMITTED' || attempt.status === 'SWITCHED_TO_PAPER') return;

    const freezeTime = nowUtcIso();
    const code =
      attempt.paper_verification_code ||
      generatePaperVerificationCode(attempt.id, attempt.student_id, freezeTime);

    db.prepare(
      `UPDATE attempts
       SET status = 'SWITCHED_TO_PAPER',
           paper_switched_at_utc = ?,
           paper_verification_code = ?,
           paper_return_requested = 0
       WHERE id = ?`
    ).run(freezeTime, code, attempt.id);

    const audit = logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'EXAMINER_MARKED_PAPER_SWITCH',
      details: `Examiner recorded switch to paper (${code}).`,
    });
    emitAuditEntry(attempt.exam_id, audit);

    const exam = getExamById(attempt.exam_id)!;
    broadcastAttemptUpdate(exam, attempt.id);
  });

  socket.on(
    'examiner:resume_from_paper',
    ({
      attemptId,
      compensateElapsed = false,
      bonusSeconds = 0,
    }: {
      attemptId: string;
      compensateElapsed?: boolean;
      bonusSeconds?: number;
    }) => {
      if (!socket.data.isExaminer) return;
      const attempt = getAttemptById(attemptId);
      if (!attempt || attempt.status !== 'SWITCHED_TO_PAPER') return;

      const nowMs = Date.now();
      const elapsedPaperSec =
        compensateElapsed && attempt.paper_switched_at_utc
          ? Math.max(0, Math.floor((nowMs - Date.parse(attempt.paper_switched_at_utc)) / 1000))
          : 0;
      const extraBonusSec = Math.max(0, Math.floor(Number(bonusSeconds) || 0));

      const promotedToken = pendingReentryTokens.get(attempt.id) || attempt.session_token;
      const hadPendingReentry = pendingReentryTokens.has(attempt.id);
      pendingReentryTokens.delete(attempt.id);

      const exam = getExamById(attempt.exam_id)!;
      const nextStatus = isExamUnlocked(exam, nowMs) ? 'ACTIVE' : 'WAITING';

      db.prepare(
        `UPDATE attempts
         SET session_token = ?,
             status = ?,
             paper_switched_at_utc = NULL,
             paper_return_requested = 0,
             paused_seconds = paused_seconds + ?,
             bonus_seconds = bonus_seconds + ?,
             is_online = 1,
             went_offline_at_utc = NULL,
             last_seen_utc = ?
         WHERE id = ?`
      ).run(promotedToken, nextStatus, elapsedPaperSec, extraBonusSec, nowUtcIso(), attempt.id);

      const audit = logAuditEvent({
        examId: attempt.exam_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        eventType: 'RESUMED_ON_PC_FROM_PAPER',
        details: `Examiner allowed student to return from paper to PC (${
          compensateElapsed ? `compensated ${elapsedPaperSec}s paper duration` : 'kept original timer'
        }${extraBonusSec > 0 ? `, +${extraBonusSec}s bonus` : ''}; paper code ${
          attempt.paper_verification_code || 'N/A'
        } retained).`,
      });
      emitAuditEntry(attempt.exam_id, audit);

      if (hadPendingReentry) {
        io.to(`attempt:${attempt.id}`).emit('reentry:approved', {
          sessionToken: promotedToken,
          server_time_utc: nowUtcIso(),
        });
      }
      io.to(`attempt:${attempt.id}`).emit('paper:resumed_to_pc', {
        sessionToken: promotedToken,
        server_time_utc: nowUtcIso(),
      });
      broadcastAttemptUpdate(exam, attempt.id);
    }
  );

  socket.on('disconnect', () => {
    const attemptId = activeSocketToAttempt.get(socket.id);
    if (!attemptId) return;
    activeSocketToAttempt.delete(socket.id);

    const stillConnected = Array.from(activeSocketToAttempt.values()).includes(attemptId);
    if (stillConnected) return;

    const attempt = getAttemptById(attemptId);
    if (!attempt) return;

    const offlineIso = nowUtcIso();
    db.prepare(
      `UPDATE attempts SET is_online = 0, went_offline_at_utc = COALESCE(went_offline_at_utc, ?), last_seen_utc = ? WHERE id = ?`
    ).run(offlineIso, offlineIso, attempt.id);

    if (attempt.status !== 'SUBMITTED' && attempt.status !== 'SWITCHED_TO_PAPER') {
      const audit = logAuditEvent({
        examId: attempt.exam_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        eventType: 'STUDENT_OFFLINE',
        details: 'Student WebSocket connection dropped.',
      });
      emitAuditEntry(attempt.exam_id, audit);
    }

    const exam = getExamById(attempt.exam_id);
    if (exam) {
      broadcastAttemptUpdate(exam, attempt.id);
    }
  });
});

// ---------------------------------------------------------------------------
// Authoritative 1-Second Server Clock Loop (Simultaneous Unlock & Auto-Submit)
// ---------------------------------------------------------------------------

setInterval(() => {
  const nowMs = Date.now();
  const exams = getAllExams();

  for (const exam of exams) {
    if (!unlockedExams.has(exam.id) && isExamUnlocked(exam, nowMs)) {
      unlockedExams.add(exam.id);
      db.prepare(`UPDATE attempts SET status = 'ACTIVE' WHERE exam_id = ? AND status = 'WAITING'`).run(
        exam.id
      );
      const audit = logAuditEvent({
        examId: exam.id,
        eventType: 'EXAM_UNLOCKED',
        details: 'Global start time reached; questions unlocked for all waiting students.',
      });
      emitAuditEntry(exam.id, audit);
      io.to(`exam:${exam.id}`).emit('exam:unlocked', {
        exam_id: exam.id,
        server_time_utc: nowUtcIso(),
      });
      for (const a of getAttemptsForExam(exam.id)) {
        broadcastAttemptUpdate(exam, a.id);
      }
    }

    const attempts = getAttemptsForExam(exam.id);
    if (exam.manual_start === 1 && exam.is_started === 0) {
      continue;
    }
    for (const attempt of attempts) {
      if (attempt.status === 'SUBMITTED' || attempt.status === 'SWITCHED_TO_PAPER') continue;
      // If student is currently offline before deadline, allow brief reconnection window before sealing if desired,
      // or seal at effectiveEndMs while permitting post-deadline offline recovery sync via went_offline_at_utc!
      const effectiveEndMs = getEffectiveEndTimeMs(exam, attempt, nowMs);
      if (nowMs >= effectiveEndMs) {
        const submittedAt = nowUtcIso();
        db.prepare(
          `UPDATE attempts
           SET status = 'SUBMITTED', submitted_at_utc = ?, pause_started_at_utc = NULL
           WHERE id = ?`
        ).run(submittedAt, attempt.id);

        const audit = logAuditEvent({
          examId: exam.id,
          attemptId: attempt.id,
          studentId: attempt.student_id,
          eventType: 'AUTO_SUBMITTED_TIME_UP',
          details: 'Server authoritative deadline reached; attempt locked and auto-submitted.',
        });
        emitAuditEntry(exam.id, audit);

        io.to(`attempt:${attempt.id}`).emit('attempt:auto_submitted', {
          attempt_id: attempt.id,
          submitted_at_utc: submittedAt,
        });
        broadcastAttemptUpdate(exam, attempt.id);
      }
    }
  }
}, 1000);

// ---------------------------------------------------------------------------
// Serve Production React Frontend
// ---------------------------------------------------------------------------

const frontendDist = path.resolve(__dirname, '..', '..', 'frontend', 'dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  app.get('/examiner*', (req, res) => {
    const ua = req.header('user-agent') || '';
    const hasSebHeader = Boolean(req.header('x-safeexambrowser-configkeyhash'));
    if (hasSebHeader || ua.includes('SEB')) {
      res.status(403).type('html').send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Restricted</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding-top: 15vh;">
  <h1>Access Restricted</h1>
  <p>The Examiner Dashboard cannot be opened inside Safe Exam Browser.</p>
</body>
</html>`);
      return;
    }
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads') || req.path.startsWith('/socket.io')) {
      next();
      return;
    }
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

const PORT = Number(process.env.PORT) || 4000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Exam Platform Server listening on http://localhost:${PORT} (UTC: ${nowUtcIso()})`);
});
