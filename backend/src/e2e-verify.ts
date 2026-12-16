import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';

const TEST_PORT = 4599;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-e2e-'));

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForServer(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(250);
  }
  throw new Error('Backend server failed to start within timeout');
}

async function run() {
  console.log('Starting isolated backend server for E2E verification...');
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      DATA_DIR: tmpDir,
      EXAMINER_PASSCODE: 'testpass',
    },
    stdio: 'pipe',
  });

  try {
    await waitForServer();
    console.log('1. Health check passed.');

    // Examiner login
    const exLoginRes = await fetch(`${BASE_URL}/api/examiner/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'testpass' }),
    });
    assert.equal(exLoginRes.status, 200);
    const { token: examinerToken } = (await exLoginRes.json()) as { token: string };
    assert.ok(examinerToken);

    // Fetch seeded synthetic multi-class exams
    const examsRes = await fetch(`${BASE_URL}/api/examiner/exams`, {
      headers: { 'x-examiner-token': examinerToken },
    });
    const { exams } = (await examsRes.json()) as {
      exams: Array<{ id: string; quiz_code: string }>;
    };
    assert.ok(exams.length >= 2, 'Should seed at least 2 concurrent synthetic exams');
    const neuroExam = exams.find((e) => e.quiz_code === 'NEURO-101')!;
    assert.ok(neuroExam);
    console.log('2. Examiner auth & multi-class synthetic exams verified.');

    // Student initial login
    const stuLogin1 = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: 'STU-101',
        studentName: 'Test Student',
        quizCode: 'NEURO-101',
      }),
    });
    assert.equal(stuLogin1.status, 200);
    const s1 = (await stuLogin1.json()) as {
      attemptId: string;
      sessionToken: string;
      reentryPending: boolean;
    };
    assert.equal(s1.reentryPending, false);

    // Second login without token -> must trigger Single-Session Re-Entry Pending
    const stuLogin2 = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: 'STU-101',
        studentName: 'Test Student',
        quizCode: 'NEURO-101',
      }),
    });
    const s2 = (await stuLogin2.json()) as {
      attemptId: string;
      sessionToken: string;
      reentryPending: boolean;
    };
    assert.equal(s2.reentryPending, true, 'Duplicate login without token must require examiner re-entry approval');
    console.log('3. Single-session lock & re-entry hold verified.');

    // Connect Examiner & Student via Socket.IO
    const examinerSock = io(BASE_URL, { transports: ['websocket'] });
    const studentSock = io(BASE_URL, { transports: ['websocket'] });

    await Promise.all([
      new Promise<void>((res) => examinerSock.on('connect', () => res())),
      new Promise<void>((res) => studentSock.on('connect', () => res())),
    ]);

    examinerSock.emit('examiner:join', { token: examinerToken, examId: neuroExam.id });
    studentSock.emit('student:join', { attemptId: s2.attemptId, token: s2.sessionToken });
    await sleep(150);

    // Examiner approves re-entry
    const reentryPromise = new Promise<string>((resolve) => {
      studentSock.once('reentry:approved', (d: { sessionToken: string }) => resolve(d.sessionToken));
    });
    examinerSock.emit('examiner:approve_reentry', { attemptId: s2.attemptId, bonusSeconds: 60 });
    const activeToken = await reentryPromise;
    assert.equal(activeToken, s2.sessionToken);
    studentSock.emit('student:join', { attemptId: s2.attemptId, token: activeToken });
    await sleep(100);
    console.log('4. Examiner real-time re-entry approval verified.');

    // Fetch student session questions
    const sessRes = await fetch(`${BASE_URL}/api/student/session/${s2.attemptId}`, {
      headers: { 'x-student-token': activeToken },
    });
    const sessData = (await sessRes.json()) as {
      questions: Array<{ id: string; question_type: string }>;
    };
    assert.equal(sessData.questions.length, 4);

    // Live answer sync over WebSocket -> verify examiner receives live answer event
    const liveAnswerPromise = new Promise<{ answer_text: string }>((resolve) => {
      examinerSock.once('dashboard:answer_updated', (d: { answer: { answer_text: string } }) =>
        resolve(d.answer)
      );
    });

    await new Promise<void>((resolve, reject) => {
      studentSock.emit(
        'answer:sync',
        {
          attemptId: s2.attemptId,
          updates: [
            {
              questionId: sessData.questions[0].id,
              answerText: 'Binocular rivalry demonstrates top-down feedback modulation across visual cortex.',
              clientUpdatedAt: new Date().toISOString(),
              revision: 1,
            },
          ],
        },
        (ack: { ok: boolean }) => (ack.ok ? resolve() : reject(new Error('Sync failed')))
      );
    });

    const receivedLive = await liveAnswerPromise;
    assert.ok(receivedLive.answer_text.includes('Binocular rivalry'));
    console.log('5. Real-time student-to-examiner live answer sync verified.');

    // Break Request + Examiner Pause Timer + Resume
    studentSock.emit('student:request_break', { reason: 'Bathroom' });
    await sleep(100);
    examinerSock.emit('examiner:approve_break', {
      attemptId: s2.attemptId,
      pauseTimer: true,
      allowClose: false,
    });
    await sleep(1100);
    examinerSock.emit('examiner:end_break', { attemptId: s2.attemptId });
    await sleep(150);

    const dashRes = await fetch(`${BASE_URL}/api/examiner/exams/${neuroExam.id}/dashboard`, {
      headers: { 'x-examiner-token': examinerToken },
    });
    const dash = (await dashRes.json()) as {
      attempts: Array<{ id: string; status: string; total_paused_seconds: number }>;
    };
    const stuAttempt = dash.attempts.find((a) => a.id === s2.attemptId)!;
    assert.equal(stuAttempt.status, 'ACTIVE');
    assert.ok(stuAttempt.total_paused_seconds >= 1, 'Paused break must accumulate paused_seconds');
    console.log('6. Examiner break approval & per-student timer pause verified.');

    // Switch to Paper -> Request Return to PC -> Examiner Decision to Resume on PC
    await new Promise<void>((resolve) => {
      studentSock.emit('student:switch_to_paper', { reason: 'Temporary Wi-Fi drop' }, () => resolve());
    });
    await sleep(200);

    studentSock.emit('student:request_return_to_pc', { reason: 'Wi-Fi restored' });
    await sleep(150);

    const dashPaperRes = await fetch(`${BASE_URL}/api/examiner/exams/${neuroExam.id}/dashboard`, {
      headers: { 'x-examiner-token': examinerToken },
    });
    const dashPaper = (await dashPaperRes.json()) as {
      attempts: Array<{
        id: string;
        status: string;
        paper_return_requested: boolean;
        paper_verification_code: string | null;
      }>;
    };
    const onPaperAttempt = dashPaper.attempts.find((a) => a.id === s2.attemptId)!;
    assert.equal(onPaperAttempt.status, 'SWITCHED_TO_PAPER');
    assert.equal(onPaperAttempt.paper_return_requested, true);
    assert.ok(onPaperAttempt.paper_verification_code?.startsWith('PPR-'));

    const resumedPromise = new Promise<void>((resolve) => {
      studentSock.once('paper:resumed_to_pc', () => resolve());
    });
    examinerSock.emit('examiner:resume_from_paper', {
      attemptId: s2.attemptId,
      compensateElapsed: true,
      bonusSeconds: 0,
    });
    await resumedPromise;
    await sleep(150);

    // Verify student is ACTIVE again and can sync new digital answers while retaining paper code history
    await new Promise<void>((resolve, reject) => {
      studentSock.emit(
        'answer:sync',
        {
          attemptId: s2.attemptId,
          updates: [
            {
              questionId: sessData.questions[1].id,
              answerText: 'Resumed on PC: MUA captures high-frequency local spiking.',
              clientUpdatedAt: new Date().toISOString(),
              revision: 1,
            },
          ],
        },
        (ack: { ok: boolean }) => (ack.ok ? resolve() : reject(new Error('Post-paper sync failed')))
      );
    });

    const dashResumedRes = await fetch(`${BASE_URL}/api/examiner/exams/${neuroExam.id}/dashboard`, {
      headers: { 'x-examiner-token': examinerToken },
    });
    const dashResumed = (await dashResumedRes.json()) as {
      attempts: Array<{ id: string; status: string; paper_verification_code: string | null }>;
    };
    const resumedAttempt = dashResumed.attempts.find((a) => a.id === s2.attemptId)!;
    assert.equal(resumedAttempt.status, 'ACTIVE');
    assert.ok(
      resumedAttempt.paper_verification_code?.startsWith('PPR-'),
      'Paper verification code must be retained for mixed script grading'
    );
    console.log('7. Switch to Paper -> Examiner decision to return student back to PC verified.');

    // SEB ConfigKeyHash anti-bypass enforcement test
    await fetch(`${BASE_URL}/api/examiner/exams/${neuroExam.id}/settings`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-examiner-token': examinerToken,
      },
      body: JSON.stringify({
        seb_required: true,
        seb_config_key_hash: 'abc123sebhash',
      }),
    });

    const blockedLogin = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: 'STU-102', quizCode: 'NEURO-101' }),
    });
    assert.equal(blockedLogin.status, 403, 'Non-SEB browser must be blocked when SEB is required');

    const allowedSebLogin = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-safeexambrowser-configkeyhash': 'abc123sebhash',
      },
      body: JSON.stringify({ studentId: 'STU-102', quizCode: 'NEURO-101' }),
    });
    assert.equal(allowedSebLogin.status, 200, 'Matching SEB ConfigKeyHash header must be allowed');
    console.log('8. Safe Exam Browser ConfigKeyHash anti-bypass check verified.');

    examinerSock.disconnect();
    studentSock.disconnect();
    console.log('ALL E2E VERIFICATION CHECKS PASSED!');
  } finally {
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    proc.kill();
    await Promise.race([exited, sleep(1000)]);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows SQLite WAL handle release delay
    }
  }
}

run().catch((err) => {
  console.error('E2E Verification Failed:', err);
  process.exit(1);
});
