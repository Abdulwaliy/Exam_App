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
  initDatabase,
  logAuditEvent,
  upsertAnswer,
  upsertGrade,
} from './db.js';
import { parseQuestionsFromCsv, parseQuestionsFromDocx, parseQuestionsFromPlainText } from './parsers.js';
import {
  generatePaperVerificationCode,
  getEffectiveEndTimeMs,
  getRemainingSeconds,
  getTotalPausedSeconds,
  isExamUnlocked,
  nowUtcIso,
} from './time.js';
import type { AttemptRow, ExamRow, QuestionRow } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsDir = path.resolve(__dirname, '..', 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

initDatabase();

const EXAMINER_PASSCODE = process.env.EXAMINER_PASSCODE || 'examiner2027';
const validExaminerTokens = new Set<string>();
const pendingReentryTokens = new Map<string, string>(); // attemptId -> pendingToken
const activeSocketToAttempt = new Map<string, string>(); // socket.id -> attemptId

// Track which exams have already broadcast their unlock event
const unlockedExams = new Set<string>();
for (const exam of getAllExams()) {
  if (isExamUnlocked(exam)) {
    unlockedExams.add(exam.id);
  }
}

const app = express();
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
// Helpers: Serialization, SEB Verification & Auth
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
  const mapped = questions.map((q) => ({
    id: q.id,
    exam_id: q.exam_id,
    order_index: q.order_index,
    prompt: q.prompt,
    question_type: q.question_type,
    options: JSON.parse(q.options_json || '[]') as string[],
    marks: q.marks,
  }));

  if (exam.shuffle_questions === 1) {
    // Deterministic per-student shuffle using attempt.id seed
    return [...mapped].sort((a, b) => {
      const ha = crypto.createHash('md5').update(`${attempt.id}:${a.id}`).digest('hex');
      const hb = crypto.createHash('md5').update(`${attempt.id}:${b.id}`).digest('hex');
      return ha.localeCompare(hb);
    });
  }
  return mapped;
}

function verifySebRequest(req: Request, exam: ExamRow): { ok: boolean; reason?: string } {
  if (exam.seb_required !== 1) return { ok: true };

  const headerConfigHash = (req.header('x-safeexambrowser-configkeyhash') || '').trim().toLowerCase();
  const userAgent = req.header('user-agent') || '';
  const expected = (exam.seb_config_key_hash || '').trim().toLowerCase();

  if (!expected) {
    // If SEB is required without a specific hash pasted yet, enforce SEB User-Agent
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

  // Support both direct ConfigKeyHash match and SEB's URL-salted SHA256(fullUrl + expectedHash)
  const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  const saltedHash = crypto.createHash('sha256').update(fullUrl + expected).digest('hex').toLowerCase();

  if (headerConfigHash !== expected && headerConfigHash !== saltedHash) {
    return {
      ok: false,
      reason: 'Invalid Safe Exam Browser configuration key. Ensure you are using the unmodified .seb file.',
    };
  }
  return { ok: true };
}

function requireExaminer(req: Request, res: Response, next: NextFunction): void {
  const token = req.header('x-examiner-token') || (req.query.token as string | undefined) || '';
  if (!token || !validExaminerTokens.has(token)) {
    res.status(401).json({ error: 'Unauthorized examiner session.' });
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
  const { passcode } = req.body as { passcode?: string };
  if (!passcode || passcode !== EXAMINER_PASSCODE) {
    res.status(401).json({ error: 'Invalid examiner passcode.' });
    return;
  }
  const token = crypto.randomBytes(24).toString('hex');
  validExaminerTokens.add(token);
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

  const auditLogs = getAuditLogsForExam(exam.id, 250);

  res.json({
    exam: {
      ...exam,
      allowed_student_ids: JSON.parse(exam.allowed_student_ids || '[]') as string[],
      shuffle_questions: exam.shuffle_questions === 1,
      seb_required: exam.seb_required === 1,
      is_unlocked: isExamUnlocked(exam, nowMs),
    },
    questions,
    attempts,
    answersByAttempt,
    gradesByAttempt,
    auditLogs,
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
      questions?: Array<{
        prompt: string;
        question_type: 'ESSAY' | 'SHORT_ANSWER' | 'MCQ';
        options?: string[];
        correct_option?: string | null;
        marks: number;
      }>;
    };

    if (!body.title || !body.quiz_code || !body.start_time_utc || !body.end_time_utc) {
      res.status(400).json({ error: 'Title, Quiz Code, Start Time, and End Time are required.' });
      return;
    }

    if (Date.parse(body.end_time_utc) <= Date.parse(body.start_time_utc)) {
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
      start_time_utc: body.start_time_utc,
      end_time_utc: body.end_time_utc,
      allowed_student_ids: body.allowed_student_ids ?? [],
      shuffle_questions: Boolean(body.shuffle_questions),
      seb_required: Boolean(body.seb_required),
      seb_config_key_hash: body.seb_config_key_hash ?? null,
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

  const { seb_required, seb_config_key_hash, end_time_utc } = req.body as {
    seb_required?: boolean;
    seb_config_key_hash?: string | null;
    end_time_utc?: string;
  };

  const nextSebReq = typeof seb_required === 'boolean' ? (seb_required ? 1 : 0) : exam.seb_required;
  const nextSebHash =
    seb_config_key_hash !== undefined ? seb_config_key_hash?.trim() || null : exam.seb_config_key_hash;
  const nextEndUtc = end_time_utc ? new Date(end_time_utc).toISOString() : exam.end_time_utc;

  db.prepare(
    `UPDATE exams SET seb_required = ?, seb_config_key_hash = ?, end_time_utc = ? WHERE id = ?`
  ).run(nextSebReq, nextSebHash, nextEndUtc, exam.id);

  logAuditEvent({
    examId: exam.id,
    eventType: 'EXAM_SETTINGS_UPDATED',
    details: `SEB Required=${nextSebReq === 1}, EndTime=${nextEndUtc}`,
  });

  const updatedExam = getExamById(exam.id)!;
  for (const attempt of getAttemptsForExam(exam.id)) {
    broadcastAttemptUpdate(updatedExam, attempt.id);
  }

  res.json({ exam: updatedExam });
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
    'Questions Answered',
    'Paused Seconds',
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
      `${answers.length}/${questions.length}`,
      getTotalPausedSeconds(a),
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

  const questions = getQuestionsForExam(exam.id);
  const attempts = getAttemptsForExam(exam.id);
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
          <p style="font-size:13px; color:#333; margin-top:0;">
            <strong>Exam:</strong> ${esc(exam.title)} (${esc(exam.quiz_code)}) &nbsp;|&nbsp;
            <strong>Status:</strong> ${esc(a.status)} &nbsp;|&nbsp;
            <strong>Paused Time:</strong> ${getTotalPausedSeconds(a)}s &nbsp;|&nbsp;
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
    <div><strong>${esc(exam.title)} (${esc(exam.quiz_code)})</strong> — ${attempts.length} Student Script(s)</div>
    <button onclick="window.print()" style="padding:6px 14px; cursor:pointer; font-weight:bold;">Print / Save as PDF</button>
  </div>
  ${studentSections || '<p>No student submissions yet.</p>'}
</body>
</html>`);
});

// ---------------------------------------------------------------------------
// Student Authentication & Session Routes
// ---------------------------------------------------------------------------

app.post('/api/student/login', (req, res) => {
  const { studentId, studentName, quizCode, existingSessionToken } = req.body as {
    studentId?: string;
    studentName?: string;
    quizCode?: string;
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
    logAuditEvent({
      examId: exam.id,
      studentId: studentId.trim(),
      eventType: 'SEB_BLOCKED',
      details: sebCheck.reason || 'Non-SEB browser blocked.',
    });
    res.status(403).json({ error: sebCheck.reason, seb_blocked: true });
    return;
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
    if (nowMs >= Date.parse(exam.end_time_utc)) {
      res.status(403).json({ error: 'This examination has already ended.' });
      return;
    }

    const attemptId = crypto.randomUUID();
    const sessionToken = crypto.randomBytes(24).toString('hex');
    const initialStatus = isExamUnlocked(exam, nowMs) ? 'ACTIVE' : 'WAITING';

    db.prepare(
      `INSERT INTO attempts (
        id, exam_id, student_id, student_name, session_token, status, is_online, last_seen_utc
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
    ).run(attemptId, exam.id, normalizedStudentId, displayName, sessionToken, initialStatus, nowUtcIso());

    logAuditEvent({
      examId: exam.id,
      attemptId,
      studentId: normalizedStudentId,
      eventType: 'STUDENT_LOGIN',
      details: `Initial login (${initialStatus}).`,
    });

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

  // Same device/browser session resuming seamlessly (e.g., page refresh or returning from approved break)
  if (existingSessionToken && existingSessionToken === existing.session_token) {
    db.prepare(`UPDATE attempts SET is_online = 1, last_seen_utc = ? WHERE id = ?`).run(
      nowUtcIso(),
      existing.id
    );
    logAuditEvent({
      examId: exam.id,
      attemptId: existing.id,
      studentId: existing.student_id,
      eventType: 'STUDENT_SESSION_RESUMED',
      details: `Resumed with matching session token (status=${existing.status}).`,
    });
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

  // Already finally submitted -> block new takeover
  if (existing.status === 'SUBMITTED') {
    res.status(403).json({
      error: `Attempt for ${existing.student_id} has already been submitted.`,
    });
    return;
  }

  // If currently SWITCHED_TO_PAPER and logging back in on a restarted/different PC without token,
  // hold for Examiner "Return to PC" decision rather than locking them out permanently.
  if (existing.status === 'SWITCHED_TO_PAPER') {
    const pendingToken = crypto.randomBytes(24).toString('hex');
    pendingReentryTokens.set(existing.id, pendingToken);

    db.prepare(
      `UPDATE attempts SET paper_return_requested = 1, last_seen_utc = ? WHERE id = ?`
    ).run(nowUtcIso(), existing.id);

    logAuditEvent({
      examId: exam.id,
      attemptId: existing.id,
      studentId: existing.student_id,
      eventType: 'PAPER_RETURN_REQUESTED',
      details: 'Student signed back in after switching to paper; awaiting examiner decision to resume on PC.',
    });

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

  // Single-session lock: different device or crashed session without token -> hold for Examiner Re-Entry Approval
  const pendingToken = crypto.randomBytes(24).toString('hex');
  pendingReentryTokens.set(existing.id, pendingToken);

  db.prepare(`UPDATE attempts SET status = 'REENTRY_PENDING', last_seen_utc = ? WHERE id = ?`).run(
    nowUtcIso(),
    existing.id
  );

  logAuditEvent({
    examId: exam.id,
    attemptId: existing.id,
    studentId: existing.student_id,
    eventType: 'REENTRY_REQUESTED',
    details: 'Second login or post-crash login held pending examiner re-entry approval.',
  });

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
    },
    attempt: enrichAttempt(exam, attempt, nowMs),
    reentryPending: isPendingCaller || attempt.status === 'REENTRY_PENDING',
    questions: isPendingCaller ? [] : questions,
    answers,
    server_time_utc: nowUtcIso(),
  });
});

// HTTP fallback for offline answer flush
app.post('/api/student/sync', (req, res) => {
  const token = req.header('x-student-token') || '';
  const { attemptId, updates } = req.body as {
    attemptId?: string;
    updates?: Array<{
      questionId: string;
      answerText: string;
      clientUpdatedAt: string;
      revision: number;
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
  const nowMs = Date.now();
  const effectiveEndMs = getEffectiveEndTimeMs(exam, attempt, nowMs);
  // Allow offline recovery flush within 30 min grace if written before paper-switch or deadline
  const graceAllowed = nowMs <= effectiveEndMs + 30 * 60 * 1000;
  if (!graceAllowed) {
    res.status(403).json({ error: 'Submission window closed.' });
    return;
  }

  const savedRows = [];
  for (const u of updates) {
    if (
      attempt.status === 'SWITCHED_TO_PAPER' &&
      attempt.paper_switched_at_utc &&
      Date.parse(u.clientUpdatedAt) > Date.parse(attempt.paper_switched_at_utc) + 5000
    ) {
      continue; // Ignore edits made after paper switch freeze
    }
    const saved = upsertAnswer({
      attemptId: attempt.id,
      questionId: u.questionId,
      answerText: u.answerText,
      clientUpdatedAt: u.clientUpdatedAt,
      revision: u.revision || 1,
    });
    autoGradeMcqIfApplicable(exam.id, attempt.id, u.questionId, u.answerText);
    savedRows.push(saved);

    io.to(`examiner:exam:${exam.id}`).emit('dashboard:answer_updated', {
      exam_id: exam.id,
      attempt_id: attempt.id,
      answer: saved,
      server_time_utc: nowUtcIso(),
    });
  }

  res.json({ ok: true, savedCount: savedRows.length, server_time_utc: nowUtcIso() });
});

// ---------------------------------------------------------------------------
// Real-Time Socket.IO Engine
// ---------------------------------------------------------------------------

io.on('connection', (socket) => {
  socket.on('examiner:join', ({ token, examId }: { token?: string; examId?: string }) => {
    if (!token || !validExaminerTokens.has(token)) {
      socket.emit('auth:error', { message: 'Invalid examiner token.' });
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
      db.prepare(`UPDATE attempts SET is_online = 1, last_seen_utc = ? WHERE id = ?`).run(
        nowUtcIso(),
        attempt.id
      );
      const exam = getExamById(attempt.exam_id)!;
      broadcastAttemptUpdate(exam, attempt.id);
    }

    socket.emit('clock:sync', { server_time_utc: nowUtcIso() });
  });

  socket.on('student:heartbeat', () => {
    const attemptId = socket.data.attemptId as string | undefined;
    if (!attemptId) return;
    const attempt = getAttemptById(attemptId);
    if (!attempt || socket.data.studentToken !== attempt.session_token) return;

    db.prepare(`UPDATE attempts SET is_online = 1, last_seen_utc = ? WHERE id = ?`).run(
      nowUtcIso(),
      attempt.id
    );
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

      const effectiveEndMs = getEffectiveEndTimeMs(exam, attempt, nowMs);
      if (nowMs > effectiveEndMs + 30 * 60 * 1000) {
        ack?.({ ok: false, error: 'Exam submission deadline has passed.' });
        return;
      }

      const syncedIds: string[] = [];
      for (const u of payload.updates || []) {
        if (
          attempt.status === 'SWITCHED_TO_PAPER' &&
          attempt.paper_switched_at_utc &&
          Date.parse(u.clientUpdatedAt) > Date.parse(attempt.paper_switched_at_utc) + 5000
        ) {
          continue;
        }
        const saved = upsertAnswer({
          attemptId: attempt.id,
          questionId: u.questionId,
          answerText: u.answerText,
          clientUpdatedAt: u.clientUpdatedAt,
          revision: u.revision || 1,
        });
        autoGradeMcqIfApplicable(exam.id, attempt.id, u.questionId, u.answerText);
        syncedIds.push(u.questionId);

        io.to(`examiner:exam:${exam.id}`).emit('dashboard:answer_updated', {
          exam_id: exam.id,
          attempt_id: attempt.id,
          answer: saved,
          server_time_utc: nowUtcIso(),
        });
      }

      db.prepare(`UPDATE attempts SET last_seen_utc = ?, is_online = 1 WHERE id = ?`).run(
        nowUtcIso(),
        attempt.id
      );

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
    logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'BREAK_REQUESTED',
      details: reason?.trim() || 'Student requested break (e.g., bathroom).',
    });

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
    const code = attempt.paper_verification_code || generatePaperVerificationCode(attempt.id, attempt.student_id, freezeTime);

    db.prepare(
      `UPDATE attempts
       SET status = 'SWITCHED_TO_PAPER',
           paper_switched_at_utc = ?,
           paper_verification_code = ?,
           paper_return_requested = 0
       WHERE id = ?`
    ).run(freezeTime, code, attempt.id);

    logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'SWITCHED_TO_PAPER',
      details: `Student switched to paper (${code}). ${payload?.reason || ''}`.trim(),
    });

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

    logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'PAPER_RETURN_REQUESTED',
      details: reason?.trim() || 'Student requested examiner permission to switch back from paper to PC.',
    });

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

    logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'STUDENT_SUBMITTED',
      details: 'Student submitted exam early/voluntarily.',
    });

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
    logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType,
      details: details || 'Student window lost focus or exited fullscreen.',
    });

    const exam = getExamById(attempt.exam_id)!;
    io.to(`examiner:exam:${exam.id}`).emit('dashboard:audit_added', {
      exam_id: exam.id,
      student_id: attempt.student_id,
      event_type: eventType,
      details: details || 'Student window lost focus or exited fullscreen.',
      created_at_utc: nowUtcIso(),
    });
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

      logAuditEvent({
        examId: attempt.exam_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        eventType: 'BREAK_APPROVED',
        details: `Examiner approved break (${pauseTimer ? 'Timer PAUSED' : 'Timer RUNNING'}${
          allowClose ? ', Window Exit Allowed' : ', Screen Privacy-Locked'
        }).`,
      });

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

    logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'BREAK_ENDED',
      details: `Examiner resumed exam (cumulative paused time: ${totalPaused}s).`,
    });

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
             last_seen_utc = ?
         WHERE id = ?`
      ).run(promotedToken, nextStatus, addedBonus, nowUtcIso(), attempt.id);

      logAuditEvent({
        examId: attempt.exam_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        eventType: 'REENTRY_APPROVED',
        details: `Examiner approved re-entry (+${addedBonus}s compensation).`,
      });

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
    const code = attempt.paper_verification_code || generatePaperVerificationCode(attempt.id, attempt.student_id, freezeTime);

    db.prepare(
      `UPDATE attempts
       SET status = 'SWITCHED_TO_PAPER',
           paper_switched_at_utc = ?,
           paper_verification_code = ?,
           paper_return_requested = 0
       WHERE id = ?`
    ).run(freezeTime, code, attempt.id);

    logAuditEvent({
      examId: attempt.exam_id,
      attemptId: attempt.id,
      studentId: attempt.student_id,
      eventType: 'EXAMINER_MARKED_PAPER_SWITCH',
      details: `Examiner recorded switch to paper (${code}).`,
    });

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
             last_seen_utc = ?
         WHERE id = ?`
      ).run(promotedToken, nextStatus, elapsedPaperSec, extraBonusSec, nowUtcIso(), attempt.id);

      logAuditEvent({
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

    // Check if another active socket exists for the same attempt before marking offline
    const stillConnected = Array.from(activeSocketToAttempt.values()).includes(attemptId);
    if (stillConnected) return;

    const attempt = getAttemptById(attemptId);
    if (!attempt) return;

    db.prepare(`UPDATE attempts SET is_online = 0, last_seen_utc = ? WHERE id = ?`).run(
      nowUtcIso(),
      attempt.id
    );

    if (attempt.status !== 'SUBMITTED' && attempt.status !== 'SWITCHED_TO_PAPER') {
      logAuditEvent({
        examId: attempt.exam_id,
        attemptId: attempt.id,
        studentId: attempt.student_id,
        eventType: 'STUDENT_OFFLINE',
        details: 'Student WebSocket connection dropped.',
      });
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
    // 1. Simultaneous global unlock when start_time_utc arrives
    if (!unlockedExams.has(exam.id) && isExamUnlocked(exam, nowMs)) {
      unlockedExams.add(exam.id);
      db.prepare(`UPDATE attempts SET status = 'ACTIVE' WHERE exam_id = ? AND status = 'WAITING'`).run(
        exam.id
      );
      logAuditEvent({
        examId: exam.id,
        eventType: 'EXAM_UNLOCKED',
        details: 'Global start time reached; questions unlocked for all waiting students.',
      });
      io.to(`exam:${exam.id}`).emit('exam:unlocked', {
        exam_id: exam.id,
        server_time_utc: nowUtcIso(),
      });
      for (const a of getAttemptsForExam(exam.id)) {
        broadcastAttemptUpdate(exam, a.id);
      }
    }

    // 2. Per-student authoritative auto-submit when effective_end_time expires
    const attempts = getAttemptsForExam(exam.id);
    for (const attempt of attempts) {
      if (attempt.status === 'SUBMITTED' || attempt.status === 'SWITCHED_TO_PAPER') continue;
      const effectiveEndMs = getEffectiveEndTimeMs(exam, attempt, nowMs);
      if (nowMs >= effectiveEndMs) {
        const submittedAt = nowUtcIso();
        db.prepare(
          `UPDATE attempts
           SET status = 'SUBMITTED', submitted_at_utc = ?, pause_started_at_utc = NULL
           WHERE id = ?`
        ).run(submittedAt, attempt.id);

        logAuditEvent({
          examId: exam.id,
          attemptId: attempt.id,
          studentId: attempt.student_id,
          eventType: 'AUTO_SUBMITTED_TIME_UP',
          details: 'Server authoritative deadline reached; attempt locked and auto-submitted.',
        });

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
// Serve Production React Frontend (Single-Service Cloud / LAN Deployment)
// ---------------------------------------------------------------------------

const frontendDist = path.resolve(__dirname, '..', '..', 'frontend', 'dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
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
