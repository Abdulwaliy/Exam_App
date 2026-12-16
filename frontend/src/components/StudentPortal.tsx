import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Coffee,
  Download,
  FileText,
  Lock,
  LogOut,
  Maximize2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { API_BASE, apiFetch, formatCountdown } from '../api';
import {
  downloadLocalBackupReceipt,
  getAllLocalAnswers,
  getUnsyncedAnswers,
  markAnswersSynced,
  saveLocalAnswer,
  seedLocalFromServer,
} from '../offlineDb';
import type { AnswerRecord, EnrichedAttempt, ExamQuestion, ExamSummary } from '../types';

interface SessionResponse {
  exam: ExamSummary;
  attempt: EnrichedAttempt;
  reentryPending: boolean;
  questions: ExamQuestion[];
  answers: AnswerRecord[];
  server_time_utc: string;
}

function getStoredTokenKey(quizCode: string, studentId: string): string {
  return `exam_token:${quizCode.trim().toUpperCase()}:${studentId.trim().toUpperCase()}`;
}

export const StudentPortal: React.FC<{ onSwitchToExaminer: () => void }> = ({
  onSwitchToExaminer,
}) => {
  // Login form state
  const [studentIdInput, setStudentIdInput] = useState('');
  const [studentNameInput, setStudentNameInput] = useState('');
  const [quizCodeInput, setQuizCodeInput] = useState('NEURO-101');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  // Active exam session state
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [exam, setExam] = useState<ExamSummary | null>(null);
  const [attempt, setAttempt] = useState<EnrichedAttempt | null>(null);
  const [reentryPending, setReentryPending] = useState(false);
  const [questions, setQuestions] = useState<ExamQuestion[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [activeQuestionIdx, setActiveQuestionIdx] = useState(0);

  // Connectivity & sync state
  const [isOnline, setIsOnline] = useState<boolean>(navigator.onLine);
  const [unsyncedCount, setUnsyncedCount] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [nowTickMs, setNowTickMs] = useState(Date.now());
  const [isFullscreen, setIsFullscreen] = useState<boolean>(Boolean(document.fullscreenElement));

  // Action modals
  const [showBreakModal, setShowBreakModal] = useState(false);
  const [breakReason, setBreakReason] = useState('Bathroom break');
  const [showPaperModal, setShowPaperModal] = useState(false);
  const [showSubmitModal, setShowSubmitModal] = useState(false);

  const socketRef = useRef<Socket | null>(null);

  const updateServerOffset = useCallback((serverTimeUtc?: string) => {
    if (!serverTimeUtc) return;
    const parsed = Date.parse(serverTimeUtc);
    if (!Number.isNaN(parsed)) {
      setServerOffsetMs(parsed - Date.now());
    }
  }, []);

  const loadFullSession = useCallback(
    async (targetAttemptId: string, token: string) => {
      const data = await apiFetch<SessionResponse>(`/api/student/session/${targetAttemptId}`, {
        headers: { 'x-student-token': token },
      });
      updateServerOffset(data.server_time_utc);
      setExam(data.exam);
      setAttempt(data.attempt);
      setReentryPending(data.reentryPending);
      setQuestions(data.questions);

      if (!data.reentryPending) {
        await seedLocalFromServer(targetAttemptId, data.answers);
        const allLocal = await getAllLocalAnswers(targetAttemptId);
        const map: Record<string, string> = {};
        for (const item of allLocal) {
          map[item.questionId] = item.answerText;
        }
        setAnswers(map);
        const pending = await getUnsyncedAnswers(targetAttemptId);
        setUnsyncedCount(pending.length);
      }
    },
    [updateServerOffset]
  );

  // Flush unsynced IndexedDB answers to server via WebSocket or HTTP fallback
  const flushOfflineAnswers = useCallback(async () => {
    if (!attemptId || !sessionToken || reentryPending) return;
    const unsynced = await getUnsyncedAnswers(attemptId);
    setUnsyncedCount(unsynced.length);
    if (unsynced.length === 0) return;

    setSyncing(true);
    const updates = unsynced.map((u) => ({
      questionId: u.questionId,
      answerText: u.answerText,
      clientUpdatedAt: u.clientUpdatedAt,
      revision: u.revision,
    }));

    try {
      const sock = socketRef.current;
      if (sock && sock.connected) {
        await new Promise<void>((resolve, reject) => {
          sock.timeout(4000).emit(
            'answer:sync',
            { attemptId, updates },
            (err: Error | null, resp?: { ok: boolean; error?: string }) => {
              if (err || !resp?.ok) {
                reject(new Error(resp?.error || 'Socket sync timeout'));
              } else {
                resolve();
              }
            }
          );
        });
      } else {
        await apiFetch('/api/student/sync', {
          method: 'POST',
          headers: { 'x-student-token': sessionToken },
          body: JSON.stringify({ attemptId, updates }),
        });
      }

      await markAnswersSynced(
        attemptId,
        unsynced.map((u) => ({ questionId: u.questionId, revision: u.revision }))
      );
      const remaining = await getUnsyncedAnswers(attemptId);
      setUnsyncedCount(remaining.length);
    } catch {
      // Remain safely stored in IndexedDB until next retry
    } finally {
      setSyncing(false);
    }
  }, [attemptId, sessionToken, reentryPending]);

  // Login handler
  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoggingIn(true);
    try {
      const tokenKey = getStoredTokenKey(quizCodeInput, studentIdInput);
      const existingSessionToken = localStorage.getItem(tokenKey) || undefined;

      const resp = await apiFetch<{
        attemptId: string;
        sessionToken: string;
        reentryPending: boolean;
        attempt: EnrichedAttempt;
        server_time_utc: string;
      }>('/api/student/login', {
        method: 'POST',
        body: JSON.stringify({
          studentId: studentIdInput.trim(),
          studentName: studentNameInput.trim(),
          quizCode: quizCodeInput.trim(),
          existingSessionToken,
        }),
      });

      if (!resp.reentryPending) {
        localStorage.setItem(tokenKey, resp.sessionToken);
      }

      setAttemptId(resp.attemptId);
      setSessionToken(resp.sessionToken);
      setReentryPending(resp.reentryPending);
      updateServerOffset(resp.server_time_utc);

      await loadFullSession(resp.attemptId, resp.sessionToken);

      // Request fullscreen when entering exam
      document.documentElement.requestFullscreen?.().catch(() => {});
    } catch (err) {
      setLoginError((err as Error).message);
    } finally {
      setLoggingIn(false);
    }
  };

  // Connect Socket.IO once logged in
  useEffect(() => {
    if (!attemptId || !sessionToken) return;

    const sock = io(API_BASE || window.location.origin, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
    });
    socketRef.current = sock;

    sock.on('connect', () => {
      setIsOnline(true);
      sock.emit('student:join', { attemptId, token: sessionToken });
      void flushOfflineAnswers();
    });

    sock.on('disconnect', () => {
      setIsOnline(false);
    });

    sock.on('clock:sync', (data: { server_time_utc: string }) => {
      updateServerOffset(data.server_time_utc);
    });

    sock.on('exam:unlocked', () => {
      void loadFullSession(attemptId, sessionToken);
    });

    sock.on('attempt:updated', (data: { attempt: EnrichedAttempt; server_time_utc: string }) => {
      updateServerOffset(data.server_time_utc);
      setAttempt(data.attempt);
    });

    sock.on('reentry:approved', (data: { sessionToken: string; server_time_utc: string }) => {
      updateServerOffset(data.server_time_utc);
      setSessionToken(data.sessionToken);
      setReentryPending(false);
      if (exam && attempt) {
        localStorage.setItem(getStoredTokenKey(exam.quiz_code, attempt.student_id), data.sessionToken);
      }
      sock.emit('student:join', { attemptId, token: data.sessionToken });
      void loadFullSession(attemptId, data.sessionToken);
    });

    sock.on('paper:resumed_to_pc', (data: { sessionToken: string; server_time_utc: string }) => {
      updateServerOffset(data.server_time_utc);
      setSessionToken(data.sessionToken);
      setReentryPending(false);
      if (exam && attempt) {
        localStorage.setItem(getStoredTokenKey(exam.quiz_code, attempt.student_id), data.sessionToken);
      }
      sock.emit('student:join', { attemptId, token: data.sessionToken });
      void loadFullSession(attemptId, data.sessionToken);
    });

    sock.on('attempt:auto_submitted', () => {
      void flushOfflineAnswers();
      void loadFullSession(attemptId, sessionToken);
    });

    const heartbeatTimer = setInterval(() => {
      if (sock.connected) {
        sock.emit('student:heartbeat');
      }
    }, 5000);

    return () => {
      clearInterval(heartbeatTimer);
      sock.disconnect();
      socketRef.current = null;
    };
  }, [attemptId, sessionToken, exam?.quiz_code, attempt?.student_id, flushOfflineAnswers, loadFullSession, updateServerOffset]);

  // Periodic 2.5s auto-sync loop + browser online/offline listeners
  useEffect(() => {
    if (!attemptId) return;
    const syncInterval = setInterval(() => {
      void flushOfflineAnswers();
    }, 2500);

    const onOnline = () => {
      setIsOnline(true);
      void flushOfflineAnswers();
    };
    const onOffline = () => setIsOnline(false);

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      clearInterval(syncInterval);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [attemptId, flushOfflineAnswers]);

  // 1-second UI clock tick
  useEffect(() => {
    const t = setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Anti-close & focus/fullscreen telemetry while exam is active
  useEffect(() => {
    if (!attempt || attempt.status !== 'ACTIVE') return;

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = 'Closing the examination window is prohibited until the exam ends.';
      return e.returnValue;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        socketRef.current?.emit('student:focus_event', {
          type: 'TAB_HIDDEN_OR_MINIMIZED',
          details: 'Exam tab lost visibility.',
        });
      }
    };

    const onBlur = () => {
      socketRef.current?.emit('student:focus_event', {
        type: 'WINDOW_BLUR',
        details: 'Exam window lost OS focus.',
      });
    };

    const onFullscreenChange = () => {
      const full = Boolean(document.fullscreenElement);
      setIsFullscreen(full);
      if (!full) {
        socketRef.current?.emit('student:focus_event', {
          type: 'FULLSCREEN_EXITED',
          details: 'Student exited browser fullscreen mode.',
        });
      }
    };

    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onBlur);
    document.addEventListener('fullscreenchange', onFullscreenChange);

    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, [attempt]);

  const handleAnswerChange = async (questionId: string, text: string) => {
    if (!attemptId || !attempt) return;
    if (attempt.status !== 'ACTIVE' && attempt.status !== 'BREAK_REQUESTED') return;

    setAnswers((prev) => ({ ...prev, [questionId]: text }));
    await saveLocalAnswer({ attemptId, questionId, answerText: text });
    const pending = await getUnsyncedAnswers(attemptId);
    setUnsyncedCount(pending.length);
  };

  const handleRequestBreak = () => {
    socketRef.current?.emit('student:request_break', { reason: breakReason });
    setShowBreakModal(false);
  };

  const handleSwitchToPaper = async () => {
    if (!attemptId || !attempt || !exam) return;
    await flushOfflineAnswers();

    if (socketRef.current?.connected) {
      socketRef.current.emit('student:switch_to_paper', { reason: 'Student switched to paper' }, () => {
        void loadFullSession(attemptId, sessionToken!);
      });
    } else {
      // Offline paper switch: freeze locally right away
      const localFreezeIso = new Date(Date.now() + serverOffsetMs).toISOString();
      setAttempt({
        ...attempt,
        status: 'SWITCHED_TO_PAPER',
        paper_switched_at_utc: localFreezeIso,
        paper_verification_code: `OFFLINE-${attemptId.slice(0, 6).toUpperCase()}`,
      });
    }
    setShowPaperModal(false);
  };

  const handleFinalSubmit = async () => {
    if (!attemptId || !sessionToken) return;
    await flushOfflineAnswers();
    socketRef.current?.emit('student:submit', {}, () => {
      void loadFullSession(attemptId, sessionToken);
    });
    setShowSubmitModal(false);
  };

  // Authoritative live countdown computation
  const authoritativeNowMs = nowTickMs + serverOffsetMs;

  const secondsUntilStart = useMemo(() => {
    if (!exam) return 0;
    return Math.max(0, Math.ceil((Date.parse(exam.start_time_utc) - authoritativeNowMs) / 1000));
  }, [exam, authoritativeNowMs]);

  const remainingExamSeconds = useMemo(() => {
    if (!attempt) return 0;
    if (attempt.status === 'ON_BREAK' && attempt.break_paused_timer) {
      return attempt.remaining_seconds;
    }
    return Math.max(0, Math.ceil((Date.parse(attempt.effective_end_utc) - authoritativeNowMs) / 1000));
  }, [attempt, authoritativeNowMs]);

  // Subtle dynamic anti-photo watermark SVG data URI
  const watermarkStyle = useMemo(() => {
    if (!attempt) return {};
    const stamp = `${attempt.student_id} • ${new Date(authoritativeNowMs).toISOString().slice(0, 16)}Z`;
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='320' height='180'><text x='20' y='110' fill='rgba(15,23,42,0.045)' font-family='monospace' font-size='14' transform='rotate(-22 140 90)'>${stamp}</text></svg>`;
    return {
      backgroundImage: `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`,
    };
  }, [attempt, authoritativeNowMs]);

  // -------------------------------------------------------------------------
  // 1. Login Screen
  // -------------------------------------------------------------------------
  if (!attemptId || !exam || !attempt) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col justify-between p-6">
        <div className="flex justify-between items-center max-w-5xl w-full mx-auto">
          <div className="flex items-center gap-2 text-slate-900 font-semibold text-lg">
            <Lock className="w-5 h-5 text-slate-700" />
            <span>Secure Examination Client</span>
          </div>
          <button
            type="button"
            onClick={onSwitchToExaminer}
            className="text-sm text-slate-600 hover:text-slate-900 underline cursor-pointer"
          >
            Examiner Dashboard &rarr;
          </button>
        </div>

        <div className="max-w-md w-full mx-auto bg-white border border-slate-300 rounded-md shadow-xs p-7">
          <h1 className="text-xl font-bold text-slate-900 mb-1">Student Examination Sign-In</h1>
          <p className="text-sm text-slate-600 mb-6">
            Enter your Student ID and the Quiz Code provided by your examiner. Once started, closing or
            switching out of the exam window is not permitted.
          </p>

          {loginError && (
            <div className="mb-4 p-3 bg-red-50 border border-red-300 text-red-800 text-sm rounded-sm">
              {loginError}
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-800 mb-1">Student ID *</label>
              <input
                type="text"
                required
                placeholder="e.g., STU-2027-014"
                value={studentIdInput}
                onChange={(e) => setStudentIdInput(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm focus:outline-none focus:border-slate-800"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-800 mb-1">Full Name</label>
              <input
                type="text"
                placeholder="e.g., Amina Yusuf"
                value={studentNameInput}
                onChange={(e) => setStudentNameInput(e.target.value)}
                className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm focus:outline-none focus:border-slate-800"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-800 mb-1">Quiz Code *</label>
              <input
                type="text"
                required
                placeholder="e.g., NEURO-101"
                value={quizCodeInput}
                onChange={(e) => setQuizCodeInput(e.target.value.toUpperCase())}
                className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm font-mono uppercase focus:outline-none focus:border-slate-800"
              />
              <p className="text-xs text-slate-500 mt-1">
                Demo synthetic codes: <code className="bg-slate-100 px-1">NEURO-101</code> or{' '}
                <code className="bg-slate-100 px-1">CS-204</code>
              </p>
            </div>

            <button
              type="submit"
              disabled={loggingIn}
              className="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white font-medium text-sm rounded-sm disabled:opacity-50 cursor-pointer"
            >
              {loggingIn ? 'Verifying Credentials...' : 'Enter Examination Session'}
            </button>
          </form>
        </div>

        <div className="text-center text-xs text-slate-500">
          Compatible with Safe Exam Browser (Windows &amp; macOS) &bull; Local Offline Auto-Save Active
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // 2. Re-Entry Pending Examiner Approval (Crash / Duplicate Login Lock)
  // -------------------------------------------------------------------------
  if (reentryPending || attempt.status === 'REENTRY_PENDING') {
    return (
      <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white border border-slate-300 rounded-md p-8 text-center">
          <AlertTriangle className="w-10 h-10 text-amber-600 mx-auto mb-3" />
          <h2 className="text-xl font-bold text-slate-900 mb-2">
            {attempt.status === 'SWITCHED_TO_PAPER'
              ? 'Waiting for Examiner Decision to Return to PC'
              : 'Waiting for Examiner Re-Entry Approval'}
          </h2>
          <p className="text-sm text-slate-600 mb-4">
            {attempt.status === 'SWITCHED_TO_PAPER' ? (
              <>
                Attempt <strong>{attempt.student_id}</strong> in <strong>{exam.quiz_code}</strong> is
                currently marked as <strong>Switched to Paper</strong>. The examiner has been notified
                and can switch your session back to the PC from their dashboard.
              </>
            ) : (
              <>
                An existing session was detected for <strong>{attempt.student_id}</strong> in{' '}
                <strong>{exam.quiz_code}</strong>. For academic integrity, re-entering after a device
                restart or disconnect requires one-click approval from the examiner's dashboard.
              </>
            )}
          </p>
          <div className="p-3 bg-slate-50 border border-slate-200 text-xs text-slate-700 rounded-sm">
            Keep this window open — your previous digital answers are preserved and will load
            automatically as soon as the examiner approves your return to the PC.
          </div>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // 3. Waiting Room (Before Global Server Start Time)
  // -------------------------------------------------------------------------
  if (attempt.status === 'WAITING' || secondsUntilStart > 0) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white border border-slate-300 rounded-md p-8 text-center">
          <Clock className="w-10 h-10 text-slate-800 mx-auto mb-3" />
          <div className="text-xs font-mono uppercase tracking-wider text-slate-500 mb-1">
            {exam.course_code} &bull; {exam.quiz_code}
          </div>
          <h1 className="text-xl font-bold text-slate-900 mb-2">{exam.title}</h1>
          <p className="text-sm text-slate-600 mb-6">
            Signed in as <strong>{attempt.student_name}</strong> ({attempt.student_id}). Questions are
            locked on the server and will appear automatically for everyone at the scheduled start time.
          </p>

          <div className="py-5 px-4 bg-slate-900 text-white rounded-sm mb-5">
            <div className="text-xs uppercase tracking-wider text-slate-300 mb-1">
              Exam Unlocks In (Server Clock)
            </div>
            <div className="text-4xl font-mono font-bold">{formatCountdown(secondsUntilStart)}</div>
          </div>

          <div className="text-xs text-slate-500">
            Connection: {isOnline ? 'Connected to Exam Server' : 'Reconnecting...'}
          </div>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // 4. Examiner-Approved Break Privacy Lock Screen
  // -------------------------------------------------------------------------
  if (attempt.status === 'ON_BREAK') {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-slate-800 border border-slate-700 rounded-md p-8 text-center">
          <Coffee className="w-10 h-10 text-amber-400 mx-auto mb-3" />
          <h2 className="text-xl font-bold mb-2">Break Approved — Screen Locked</h2>
          <p className="text-sm text-slate-300 mb-5">
            Student <strong>{attempt.student_id}</strong> is currently on an examiner-approved break.
            Exam content is hidden to protect screen privacy.
          </p>

          <div className="p-4 bg-slate-900 border border-slate-700 rounded-sm mb-5">
            <div className="text-xs uppercase tracking-wider text-slate-400 mb-1">
              {attempt.break_paused_timer ? 'Timer Status: PAUSED' : 'Timer Status: RUNNING'}
            </div>
            <div className="text-3xl font-mono font-bold">
              {formatCountdown(remainingExamSeconds)}
            </div>
          </div>

          {attempt.break_allow_close ? (
            <a
              href="/seb-quit"
              className="inline-flex items-center gap-2 px-4 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-sm rounded-sm"
            >
              <LogOut className="w-4 h-4" />
              Close Safe Exam Browser Window
            </a>
          ) : (
            <p className="text-xs text-slate-400">
              When you return, notify the examiner to unlock and resume your session.
            </p>
          )}
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // 5. Switched to Paper Freeze Screen
  // -------------------------------------------------------------------------
  if (attempt.status === 'SWITCHED_TO_PAPER') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white border border-slate-300 rounded-md p-8">
          <div className="flex items-center gap-2 text-amber-700 font-bold text-lg mb-2">
            <FileText className="w-6 h-6" />
            <span>Digital Attempt Frozen — Switched to Paper</span>
          </div>
          <p className="text-sm text-slate-700 mb-4">
            All digital answers written before switching have been locked and preserved for{' '}
            <strong>{attempt.student_id}</strong>. You may continue the remainder of your exam on paper.
          </p>

          <div className="p-4 bg-slate-100 border border-slate-300 rounded-sm text-sm space-y-1 mb-5 font-mono">
            <div>
              <strong>Student ID:</strong> {attempt.student_id}
            </div>
            <div>
              <strong>Paper Verification Code:</strong> {attempt.paper_verification_code || 'PENDING'}
            </div>
            <div>
              <strong>Frozen At (UTC):</strong> {attempt.paper_switched_at_utc}
            </div>
            <div>
              <strong>Sync Status:</strong>{' '}
              {unsyncedCount === 0
                ? 'All digital answers synced to Examiner Dashboard'
                : `${unsyncedCount} answer(s) saved locally — will auto-sync on Wi-Fi reconnect`}
            </div>
          </div>

          <p className="text-xs text-slate-600 mb-4">
            Please write your <strong>Student ID</strong> and the <strong>Paper Verification Code</strong>{' '}
            above at the top of your paper answer booklet. If your network/PC issue is resolved, the
            examiner can switch you back to typing on this PC at any time.
          </p>

          <div className="mb-4 p-3 bg-amber-50 border border-amber-300 rounded-sm flex flex-wrap items-center justify-between gap-2">
            {attempt.paper_return_requested ? (
              <span className="text-xs font-semibold text-amber-900">
                Return-to-PC request sent — awaiting examiner decision on dashboard...
              </span>
            ) : (
              <>
                <span className="text-xs text-amber-950">
                  Ready to resume typing on this computer?
                </span>
                <button
                  type="button"
                  disabled={!isOnline}
                  onClick={() =>
                    socketRef.current?.emit('student:request_return_to_pc', {
                      reason: 'Student ready to resume digital writing on PC',
                    })
                  }
                  className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-semibold rounded-sm cursor-pointer"
                >
                  {isOnline ? 'Request Return to PC' : 'Reconnect Wi-Fi to Request Return'}
                </button>
              </>
            )}
          </div>

          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() =>
                void downloadLocalBackupReceipt({
                  studentId: attempt.student_id,
                  quizCode: exam.quiz_code,
                  attemptId: attempt.id,
                  paperVerificationCode: attempt.paper_verification_code,
                })
              }
              className="inline-flex items-center gap-2 px-4 py-2 border border-slate-400 hover:bg-slate-100 text-slate-900 text-sm font-medium rounded-sm cursor-pointer"
            >
              <Download className="w-4 h-4" />
              Download Local Backup File (.json)
            </button>
            <a
              href="/seb-quit"
              className="inline-flex items-center gap-2 px-4 py-2 bg-slate-900 text-white text-sm font-medium rounded-sm"
            >
              Exit Safe Exam Browser
            </a>
          </div>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // 6. Final Submitted Receipt Screen
  // -------------------------------------------------------------------------
  if (attempt.status === 'SUBMITTED') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white border border-slate-300 rounded-md p-8 text-center">
          <CheckCircle2 className="w-12 h-12 text-emerald-700 mx-auto mb-3" />
          <h2 className="text-xl font-bold text-slate-900 mb-2">Examination Submitted</h2>
          <p className="text-sm text-slate-600 mb-5">
            Your responses for <strong>{exam.title}</strong> have been locked and recorded under Student
            ID <strong>{attempt.student_id}</strong>.
          </p>
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-sm text-xs font-mono text-slate-700 mb-6">
            Submitted At: {attempt.submitted_at_utc || 'Recorded'} &bull;{' '}
            {unsyncedCount === 0
              ? '100% Synced to Examiner Dashboard'
              : `Syncing ${unsyncedCount} remaining item(s)...`}
          </div>
          <a
            href="/seb-quit"
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium rounded-sm"
          >
            Exit Safe Exam Browser
          </a>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // 7. Active Locked Examination Workspace
  // -------------------------------------------------------------------------
  const currentQuestion = questions[activeQuestionIdx];
  const answeredCount = questions.filter((q) => (answers[q.id] || '').trim().length > 0).length;

  return (
    <div className="min-h-screen flex flex-col bg-white" style={watermarkStyle}>
      {/* Top Authoritative Status & Control Bar */}
      <header className="bg-slate-900 text-white px-5 py-3 flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 sticky top-0 z-20">
        <div>
          <div className="text-xs text-slate-300 font-mono">
            {exam.course_code} ({exam.quiz_code}) &bull; Student: <strong>{attempt.student_id}</strong>
          </div>
          <div className="text-sm font-semibold">{exam.title}</div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Live Offline-First Sync Badge */}
          <div
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-sm text-xs font-medium border ${
              !isOnline
                ? 'bg-amber-950 border-amber-600 text-amber-200'
                : unsyncedCount > 0 || syncing
                ? 'bg-slate-800 border-slate-600 text-slate-200'
                : 'bg-emerald-950 border-emerald-700 text-emerald-200'
            }`}
          >
            {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span>
              {!isOnline
                ? `Offline — Saved Locally (${unsyncedCount} queued)`
                : unsyncedCount > 0 || syncing
                ? 'Syncing...'
                : 'Saved & Synced'}
            </span>
          </div>

          {/* Authoritative Server Countdown */}
          <div
            className={`px-3 py-1 rounded-sm font-mono text-base font-bold border ${
              remainingExamSeconds <= 300
                ? 'bg-red-950 border-red-500 text-red-200'
                : 'bg-slate-800 border-slate-600 text-white'
            }`}
          >
            {formatCountdown(remainingExamSeconds)}
          </div>

          {/* Break Request Button */}
          {attempt.status === 'BREAK_REQUESTED' ? (
            <span className="px-3 py-1.5 bg-amber-700 text-white text-xs font-medium rounded-sm">
              Break Requested (Awaiting Examiner...)
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setShowBreakModal(true)}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-600 text-xs font-medium rounded-sm cursor-pointer"
            >
              Request Break
            </button>
          )}

          {/* Switch to Paper Fallback */}
          <button
            type="button"
            onClick={() => setShowPaperModal(true)}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-600 text-xs font-medium rounded-sm cursor-pointer"
          >
            Switch to Paper
          </button>

          {/* Final Submit */}
          <button
            type="button"
            onClick={() => setShowSubmitModal(true)}
            className="px-3.5 py-1.5 bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-semibold rounded-sm cursor-pointer"
          >
            Submit Exam
          </button>
        </div>
      </header>

      {/* Fullscreen Reminder Banner (if tested outside SEB and exited fullscreen) */}
      {!isFullscreen && (
        <div className="bg-amber-50 border-b border-amber-300 px-5 py-2 flex items-center justify-between text-xs text-amber-900">
          <span>
            Fullscreen exam mode is required. Exiting fullscreen or switching windows is logged on the
            examiner dashboard.
          </span>
          <button
            type="button"
            onClick={() => document.documentElement.requestFullscreen?.().catch(() => {})}
            className="inline-flex items-center gap-1 px-2.5 py-1 bg-amber-800 text-white rounded-sm font-medium cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" />
            Return to Fullscreen
          </button>
        </div>
      )}

      {/* Offline Reassurance Banner */}
      {!isOnline && (
        <div className="bg-amber-100 border-b border-amber-300 px-5 py-2 text-xs text-amber-950 flex items-center justify-between">
          <span>
            <strong>Network disconnected:</strong> Every word you type is safely saved on this computer
            and will sync automatically when Wi-Fi returns. You may keep typing or click{' '}
            <strong>Switch to Paper</strong> at any time.
          </span>
        </div>
      )}

      {/* Main Writing Workspace: Split-Screen PDF Mode vs. Structured Questions Mode */}
      {exam.question_mode === 'PDF_SPLIT' && exam.pdf_url ? (
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-2 min-h-0">
          <div className="border-r border-slate-300 bg-slate-100 flex flex-col min-h-[75vh]">
            <div className="px-4 py-2 bg-slate-200 border-b border-slate-300 text-xs font-semibold text-slate-700">
              Examination Question Paper (PDF)
            </div>
            <iframe
              title="Exam Question Paper"
              src={`${API_BASE}${exam.pdf_url}`}
              className="w-full flex-1 min-h-[70vh]"
            />
          </div>

          <div className="p-6 overflow-y-auto space-y-6">
            <div className="text-sm text-slate-600 border-b border-slate-200 pb-2">
              Type your numbered responses below ({answeredCount}/{questions.length} answered).
            </div>
            {questions.map((q, idx) => {
              const val = answers[q.id] || '';
              const words = val.trim() ? val.trim().split(/\s+/).length : 0;
              return (
                <div key={q.id} className="border border-slate-300 rounded-sm p-4 bg-white/90">
                  <div className="flex justify-between items-center mb-2">
                    <span className="font-bold text-sm text-slate-900">
                      Question {idx + 1} ({q.marks} marks)
                    </span>
                    <span className="text-xs text-slate-500">{words} words</span>
                  </div>
                  <textarea
                    rows={8}
                    value={val}
                    onChange={(e) => void handleAnswerChange(q.id, e.target.value)}
                    placeholder={`Type your answer for Question ${idx + 1} here...`}
                    className="w-full p-3 border border-slate-300 rounded-sm text-sm leading-relaxed focus:outline-none focus:border-slate-800"
                  />
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="flex-1 flex min-h-0">
          {/* Left Question Navigator */}
          <aside className="w-60 border-r border-slate-200 bg-slate-50/90 p-4 flex flex-col justify-between">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
                Questions ({answeredCount}/{questions.length})
              </div>
              <div className="grid grid-cols-4 gap-2">
                {questions.map((q, idx) => {
                  const hasAnswer = (answers[q.id] || '').trim().length > 0;
                  const isCurrent = idx === activeQuestionIdx;
                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => setActiveQuestionIdx(idx)}
                      className={`py-2 text-xs font-mono font-semibold rounded-sm border cursor-pointer ${
                        isCurrent
                          ? 'bg-slate-900 text-white border-slate-900'
                          : hasAnswer
                          ? 'bg-emerald-50 text-emerald-900 border-emerald-400'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      {idx + 1}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="text-xs text-slate-500 border-t border-slate-200 pt-3 space-y-1">
              <div>Green = Response saved</div>
              <div>Auto-saves locally on every keystroke</div>
            </div>
          </aside>

          {/* Right Active Question & Answer Editor */}
          <main className="flex-1 p-8 max-w-4xl mx-auto w-full">
            {currentQuestion ? (
              <div>
                <div className="flex items-center justify-between border-b border-slate-200 pb-3 mb-4">
                  <span className="text-xs font-mono uppercase tracking-wider text-slate-500">
                    Question {activeQuestionIdx + 1} of {questions.length} &bull;{' '}
                    {currentQuestion.question_type.replace('_', ' ')}
                  </span>
                  <span className="text-xs font-semibold px-2 py-0.5 bg-slate-100 border border-slate-300 rounded-sm">
                    {currentQuestion.marks} Marks
                  </span>
                </div>

                <div className="exam-no-select text-base text-slate-900 font-medium leading-relaxed whitespace-pre-wrap mb-6">
                  {currentQuestion.prompt}
                </div>

                {currentQuestion.question_type === 'MCQ' ? (
                  <div className="space-y-2.5">
                    {currentQuestion.options.map((opt) => {
                      const selected = answers[currentQuestion.id] === opt;
                      return (
                        <label
                          key={opt}
                          className={`flex items-center gap-3 p-3.5 border rounded-sm cursor-pointer ${
                            selected
                              ? 'border-slate-900 bg-slate-100 font-medium'
                              : 'border-slate-300 bg-white hover:bg-slate-50'
                          }`}
                        >
                          <input
                            type="radio"
                            name={`mcq-${currentQuestion.id}`}
                            checked={selected}
                            onChange={() => void handleAnswerChange(currentQuestion.id, opt)}
                          />
                          <span className="text-sm text-slate-900">{opt}</span>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <div>
                    <textarea
                      rows={currentQuestion.question_type === 'ESSAY' ? 15 : 6}
                      value={answers[currentQuestion.id] || ''}
                      onChange={(e) => void handleAnswerChange(currentQuestion.id, e.target.value)}
                      placeholder="Type your response here. Your work is saved automatically as you type..."
                      className="w-full p-4 border border-slate-300 rounded-sm text-base leading-relaxed bg-white/95 focus:outline-none focus:border-slate-900"
                    />
                    <div className="flex justify-between items-center mt-2 text-xs text-slate-500">
                      <span>
                        Word count:{' '}
                        {(answers[currentQuestion.id] || '').trim()
                          ? (answers[currentQuestion.id] || '').trim().split(/\s+/).length
                          : 0}
                      </span>
                      <span>Saved locally &amp; auto-synced to examiner dashboard</span>
                    </div>
                  </div>
                )}

                <div className="flex justify-between items-center mt-8 pt-4 border-t border-slate-200">
                  <button
                    type="button"
                    disabled={activeQuestionIdx === 0}
                    onClick={() => setActiveQuestionIdx((i) => Math.max(0, i - 1))}
                    className="px-4 py-2 border border-slate-300 text-sm rounded-sm disabled:opacity-40 cursor-pointer"
                  >
                    &larr; Previous Question
                  </button>
                  <button
                    type="button"
                    disabled={activeQuestionIdx === questions.length - 1}
                    onClick={() =>
                      setActiveQuestionIdx((i) => Math.min(questions.length - 1, i + 1))
                    }
                    className="px-4 py-2 bg-slate-900 text-white text-sm rounded-sm disabled:opacity-40 cursor-pointer"
                  >
                    Next Question &rarr;
                  </button>
                </div>
              </div>
            ) : (
              <p className="text-sm text-slate-500">Loading examination questions...</p>
            )}
          </main>
        </div>
      )}

      {/* Break Request Modal */}
      {showBreakModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white border border-slate-300 rounded-md max-w-md w-full p-6">
            <h3 className="text-base font-bold text-slate-900 mb-2">
              Request Examiner Permission for Break
            </h3>
            <p className="text-sm text-slate-600 mb-4">
              You cannot close the exam window on your own. Sending a request alerts the examiner, who
              can approve the break and choose whether to pause your timer or keep it running.
            </p>
            <input
              type="text"
              value={breakReason}
              onChange={(e) => setBreakReason(e.target.value)}
              placeholder="Reason (e.g., Bathroom break)"
              className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm mb-4"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowBreakModal(false)}
                className="px-4 py-2 border border-slate-300 text-sm rounded-sm cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleRequestBreak}
                className="px-4 py-2 bg-slate-900 text-white text-sm font-medium rounded-sm cursor-pointer"
              >
                Send Break Request
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Switch to Paper Confirmation Modal */}
      {showPaperModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white border border-slate-300 rounded-md max-w-md w-full p-6">
            <h3 className="text-base font-bold text-slate-900 mb-2">
              Freeze Digital Work &amp; Switch to Paper?
            </h3>
            <p className="text-sm text-slate-600 mb-4">
              Everything you have already typed ({answeredCount} of {questions.length} questions) is
              safely preserved and will not be lost. Your digital attempt will freeze with a timestamp
              and verification code so you can finish the rest on paper.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowPaperModal(false)}
                className="px-4 py-2 border border-slate-300 text-sm rounded-sm cursor-pointer"
              >
                Continue Typing
              </button>
              <button
                type="button"
                onClick={() => void handleSwitchToPaper()}
                className="px-4 py-2 bg-amber-700 hover:bg-amber-800 text-white text-sm font-medium rounded-sm cursor-pointer"
              >
                Confirm Switch to Paper
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Final Submit Confirmation Modal */}
      {showSubmitModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white border border-slate-300 rounded-md max-w-md w-full p-6">
            <h3 className="text-base font-bold text-slate-900 mb-2">Submit Final Examination?</h3>
            <p className="text-sm text-slate-600 mb-4">
              You have answered <strong>{answeredCount}</strong> of <strong>{questions.length}</strong>{' '}
              questions. Once submitted, you will not be able to edit your responses.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSubmitModal(false)}
                className="px-4 py-2 border border-slate-300 text-sm rounded-sm cursor-pointer"
              >
                Return to Exam
              </button>
              <button
                type="button"
                onClick={() => void handleFinalSubmit()}
                className="px-4 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-sm font-semibold rounded-sm cursor-pointer"
              >
                Confirm Final Submission
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
