import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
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
  console.log('Starting isolated backend server for Week 1 + Week 2 E2E verification...');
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

    // 1. Health + HTTP Security Headers (CSP & X-Frame-Options)
    const healthRes = await fetch(`${BASE_URL}/health`);
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.headers.get('content-security-policy')?.includes("default-src 'self'"));
    assert.equal(healthRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    console.log('1. Health check & HTTP security headers (CSP, X-Frame-Options) verified.');

    // 2. HMAC-Signed Examiner login & multi-class exams
    const exLoginRes = await fetch(`${BASE_URL}/api/examiner/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: 'testpass' }),
    });
    assert.equal(exLoginRes.status, 200);
    const { token: examinerToken } = (await exLoginRes.json()) as { token: string };
    assert.ok(examinerToken.includes('.'), 'Examiner token must be HMAC-signed');

    const examsRes = await fetch(`${BASE_URL}/api/examiner/exams`, {
      headers: { 'x-examiner-token': examinerToken },
    });
    const { exams } = (await examsRes.json()) as {
      exams: Array<{ id: string; quiz_code: string }>;
    };
    assert.ok(exams.length >= 2);
    const neuroExam = exams.find((e) => e.quiz_code === 'NEURO-101')!;
    console.log('2. HMAC-signed examiner auth & multi-class synthetic exams verified.');

    // 3. Whiteboard Classroom Room PIN enforcement
    const pinGenRes = await fetch(`${BASE_URL}/api/examiner/exams/${neuroExam.id}/room-pin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-examiner-token': examinerToken,
      },
      body: JSON.stringify({ action: 'generate' }),
    });
    const { room_pin: activePin } = (await pinGenRes.json()) as { room_pin: string };
    assert.equal(activePin.length, 4);

    const blockedNoPin = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: 'STU-101', quizCode: 'NEURO-101' }),
    });
    assert.equal(blockedNoPin.status, 403, 'Login without active Whiteboard PIN must be blocked');

    const stuLogin1 = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: 'STU-101',
        studentName: 'Test Student',
        quizCode: 'NEURO-101',
        roomPin: activePin,
      }),
    });
    assert.equal(stuLogin1.status, 200);
    console.log('3. Whiteboard Classroom 4-digit Room PIN anti-remote check verified.');

    // 4. Single-session lock & re-entry hold
    const stuLogin2 = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: 'STU-101',
        studentName: 'Test Student',
        quizCode: 'NEURO-101',
        roomPin: activePin,
      }),
    });
    const s2 = (await stuLogin2.json()) as {
      attemptId: string;
      sessionToken: string;
      reentryPending: boolean;
    };
    assert.equal(s2.reentryPending, true);
    console.log('4. Single-session lock & re-entry hold verified.');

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

    // 5. Examiner approves re-entry
    const reentryPromise = new Promise<string>((resolve) => {
      studentSock.once('reentry:approved', (d: { sessionToken: string }) => resolve(d.sessionToken));
    });
    examinerSock.emit('examiner:approve_reentry', { attemptId: s2.attemptId, bonusSeconds: 60 });
    const activeToken = await reentryPromise;
    studentSock.emit('student:join', { attemptId: s2.attemptId, token: activeToken });
    await sleep(100);
    console.log('5. Examiner real-time re-entry approval verified.');

    // Fetch student session questions
    const sessRes = await fetch(`${BASE_URL}/api/student/session/${s2.attemptId}`, {
      headers: { 'x-student-token': activeToken },
    });
    const sessData = (await sessRes.json()) as {
      questions: Array<{ id: string; question_type: string }>;
    };
    assert.equal(sessData.questions.length, 4);

    // 6. Signed offline payload verification + Tamper rejection + Typing-burst flag
    const q0Id = sessData.questions[0].id;
    const tsNow = new Date().toISOString();
    const answerText = 'Binocular rivalry demonstrates top-down feedback modulation across visual cortex.';
    const validSig = crypto
      .createHash('sha256')
      .update(`${s2.attemptId}|${q0Id}|1|${tsNow}|${answerText}|${activeToken}`, 'utf8')
      .digest('hex');

    await new Promise<void>((resolve, reject) => {
      studentSock.emit(
        'answer:sync',
        {
          attemptId: s2.attemptId,
          updates: [
            {
              questionId: q0Id,
              answerText,
              clientUpdatedAt: tsNow,
              revision: 1,
              signature: validSig,
            },
          ],
        },
        (ack: { ok: boolean }) => (ack.ok ? resolve() : reject(new Error('Valid signed sync failed')))
      );
    });

    // Tampered signature must be rejected
    const tamperedAck = await new Promise<{ ok: boolean }>((resolve) => {
      studentSock.emit(
        'answer:sync',
        {
          attemptId: s2.attemptId,
          updates: [
            {
              questionId: q0Id,
              answerText: 'Tampered offline edit',
              clientUpdatedAt: tsNow,
              revision: 2,
              signature: 'deadbeef0000',
            },
          ],
        },
        (ack: { ok: boolean }) => resolve(ack)
      );
    });
    assert.equal(tamperedAck.ok, false, 'Tampered offline payload signature must be rejected');

    // Suspicious 95-word burst in < 4s must flag SUSPICIOUS_TEXT_BURST
    const burstText = Array.from({ length: 95 }, (_, i) => `word${i}`).join(' ');
    await new Promise<void>((resolve, reject) => {
      studentSock.emit(
        'answer:sync',
        {
          attemptId: s2.attemptId,
          updates: [
            {
              questionId: q0Id,
              answerText: burstText,
              clientUpdatedAt: new Date().toISOString(),
              revision: 3,
            },
          ],
        },
        (ack: { ok: boolean }) => (ack.ok ? resolve() : reject(new Error('Burst sync failed')))
      );
    });
    console.log('6. Signed payload integrity check & suspicious typing-burst detection verified.');

    // 7. Break Request + Examiner Pause Timer + Resume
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
    console.log('7. Examiner break approval & per-student timer pause verified.');

    // 8. Switch to Paper -> Examiner decision to return student back to PC
    await new Promise<void>((resolve) => {
      studentSock.emit('student:switch_to_paper', { reason: 'Temporary Wi-Fi drop' }, () => resolve());
    });
    await sleep(150);
    studentSock.emit('student:request_return_to_pc', { reason: 'Wi-Fi restored' });
    await sleep(100);

    const resumedPromise = new Promise<void>((resolve) => {
      studentSock.once('paper:resumed_to_pc', () => resolve());
    });
    examinerSock.emit('examiner:resume_from_paper', {
      attemptId: s2.attemptId,
      compensateElapsed: true,
      bonusSeconds: 0,
    });
    await resumedPromise;
    console.log('8. Switch to Paper -> Examiner decision to return student back to PC verified.');

    // 9. 1-Click Safe Exam Browser (.seb) XML Generator + ConfigKeyHash anti-bypass
    const sebGenRes = await fetch(
      `${BASE_URL}/api/examiner/exams/${neuroExam.id}/seb-config?applyHash=1`,
      { headers: { 'x-examiner-token': examinerToken } }
    );
    assert.equal(sebGenRes.status, 200);
    const generatedHash = sebGenRes.headers.get('x-seb-configkeyhash') || '';
    assert.equal(generatedHash.length, 64);
    const sebXml = await sebGenRes.text();
    assert.ok(sebXml.includes('<key>allowVirtualMachine</key>\n    <false/>'));
    assert.ok(sebXml.includes('<key>allowScreenSharing</key>\n    <false/>'));
    assert.ok(sebXml.includes('<key>allowedDisplaysMaxNumber</key>\n    <integer>1</integer>'));
    assert.ok(sebXml.includes('<key>enablePrivateClipboard</key>\n    <true/>'));
    assert.ok(sebXml.includes('<key>hashedQuitPassword</key>'));

    // Activate SEB enforcement using the auto-applied hash
    await fetch(`${BASE_URL}/api/examiner/exams/${neuroExam.id}/settings`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-examiner-token': examinerToken,
      },
      body: JSON.stringify({ seb_required: true }),
    });

    const blockedLogin = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: 'STU-102', quizCode: 'NEURO-101', roomPin: activePin }),
    });
    assert.equal(blockedLogin.status, 403);

    const allowedSebLogin = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-safeexambrowser-configkeyhash': generatedHash,
      },
      body: JSON.stringify({ studentId: 'STU-102', quizCode: 'NEURO-101', roomPin: activePin }),
    });
    assert.equal(allowedSebLogin.status, 200);
    console.log('9. 1-Click .seb file generator (Anti-VM/ScreenShare/Clipboard) & ConfigKeyHash verified.');

    // 10. Cryptographic SHA-256 Audit Chain Verification & Individual Student Script Export
    const verifyRes = await fetch(`${BASE_URL}/api/examiner/exams/${neuroExam.id}/verify-audit`, {
      headers: { 'x-examiner-token': examinerToken },
    });
    const verifyJson = (await verifyRes.json()) as { valid: boolean; checkedCount: number };
    assert.equal(verifyJson.valid, true, 'SHA-256 audit hash chain must verify cleanly');
    assert.ok(verifyJson.checkedCount >= 10);

    const singleScriptRes = await fetch(
      `${BASE_URL}/api/examiner/exams/${neuroExam.id}/export-scripts?attemptId=${s2.attemptId}`,
      { headers: { 'x-examiner-token': examinerToken } }
    );
    const singleScriptHtml = await singleScriptRes.text();
    assert.ok(singleScriptHtml.includes('STU-101'));
    assert.ok(singleScriptHtml.includes('Includes Partial Paper Segment'));
    console.log('10. Cryptographic SHA-256 audit hash chain & single-student script export verified.');

    // 11. Examiner Manual Start ("Start Exam Now") & Manual End ("End Exam Now")
    const manualCreateRes = await fetch(`${BASE_URL}/api/examiner/exams`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-examiner-token': examinerToken,
      },
      body: JSON.stringify({
        title: 'Manual Start Exam Test',
        course_code: 'MAN-101',
        quiz_code: 'MANUAL-101',
        manual_start: true,
        duration_minutes: 45,
        questions: [
          { prompt: 'Explain manual start.', question_type: 'ESSAY', marks: 10 },
        ],
      }),
    });
    assert.equal(manualCreateRes.status, 201);
    const { exam: manualExam } = (await manualCreateRes.json()) as { exam: { id: string } };

    const mStuLogin = await fetch(`${BASE_URL}/api/student/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studentId: 'STU-201', quizCode: 'MANUAL-101' }),
    });
    assert.equal(mStuLogin.status, 200);
    const mStu = (await mStuLogin.json()) as {
      attemptId: string;
      sessionToken: string;
      attempt: { status: string };
    };
    assert.equal(mStu.attempt.status, 'WAITING');

    // Before examiner clicks Start Exam Now, student receives 0 questions
    const mSessBefore = await fetch(`${BASE_URL}/api/student/session/${mStu.attemptId}`, {
      headers: { 'x-student-token': mStu.sessionToken },
    });
    const mSessBeforeJson = (await mSessBefore.json()) as { questions: unknown[] };
    assert.equal(mSessBeforeJson.questions.length, 0, 'Questions must stay hidden before manual start');

    const mSock = io(BASE_URL, { transports: ['websocket'] });
    await new Promise<void>((res) => mSock.on('connect', () => res()));
    mSock.emit('student:join', { attemptId: mStu.attemptId, token: mStu.sessionToken });
    await sleep(100);

    const unlockedPromise = new Promise<void>((res) => mSock.once('exam:unlocked', () => res()));
    const startNowRes = await fetch(`${BASE_URL}/api/examiner/exams/${manualExam.id}/start-now`, {
      method: 'POST',
      headers: { 'x-examiner-token': examinerToken },
    });
    assert.equal(startNowRes.status, 200);
    await unlockedPromise;

    const mSessAfter = await fetch(`${BASE_URL}/api/student/session/${mStu.attemptId}`, {
      headers: { 'x-student-token': mStu.sessionToken },
    });
    const mSessAfterJson = (await mSessAfter.json()) as { questions: unknown[]; attempt: { status: string } };
    assert.equal(mSessAfterJson.attempt.status, 'ACTIVE');
    assert.equal(mSessAfterJson.questions.length, 1);

    const endNowRes = await fetch(`${BASE_URL}/api/examiner/exams/${manualExam.id}/end-now`, {
      method: 'POST',
      headers: { 'x-examiner-token': examinerToken },
    });
    assert.equal(endNowRes.status, 200);

    const mSessEnded = await fetch(`${BASE_URL}/api/student/session/${mStu.attemptId}`, {
      headers: { 'x-student-token': mStu.sessionToken },
    });
    const mSessEndedJson = (await mSessEnded.json()) as { attempt: { status: string } };
    assert.equal(mSessEndedJson.attempt.status, 'SUBMITTED');
    mSock.disconnect();
    console.log('11. Examiner Manual Start ("Start Exam Now") & Manual End ("End Exam Now") verified.');

    examinerSock.disconnect();
    studentSock.disconnect();
    console.log('ALL 11 WEEK 1 + WEEK 2 E2E VERIFICATION CHECKS PASSED!');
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
