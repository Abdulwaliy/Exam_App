import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  AlertCircle,
  CheckCircle,
  Clock,
  Download,
  FileSpreadsheet,
  FileUp,
  KeyRound,
  PauseCircle,
  PlayCircle,
  Plus,
  Printer,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Users,
} from 'lucide-react';
import { API_BASE, apiFetch, formatCountdown } from '../api';
import type {
  AnswerRecord,
  AuditLogRecord,
  EnrichedAttempt,
  ExamQuestion,
  ExamSummary,
  GradeRecord,
  QuestionDraft,
  QuestionMode,
} from '../types';

interface DashboardPayload {
  exam: ExamSummary;
  questions: ExamQuestion[];
  attempts: EnrichedAttempt[];
  answersByAttempt: Record<string, AnswerRecord[]>;
  gradesByAttempt: Record<string, GradeRecord[]>;
  auditLogs: AuditLogRecord[];
  auditVerification?: { valid: boolean; checkedCount: number; brokenAtId?: number };
  server_time_utc: string;
}

export const ExaminerPortal: React.FC<{ onSwitchToStudent: () => void }> = ({
  onSwitchToStudent,
}) => {
  const [token, setToken] = useState<string | null>(() => sessionStorage.getItem('examiner_token'));
  const [passcodeInput, setPasscodeInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  const [exams, setExams] = useState<ExamSummary[]>([]);
  const [selectedExamId, setSelectedExamId] = useState<string | null>(null);
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<'students' | 'questions' | 'audit' | 'settings'>('students');
  const [allowBreakWindowClose, setAllowBreakWindowClose] = useState(false);

  // Audit filter states
  const [auditStudentFilter, setAuditStudentFilter] = useState<string>('ALL');
  const [auditCategoryFilter, setAuditCategoryFilter] = useState<
    'ALL' | 'SECURITY' | 'BREAK_PAPER' | 'SESSION'
  >('ALL');

  // Clock sync
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [nowTickMs, setNowTickMs] = useState(Date.now());

  // Create Exam Modal State
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [uploadMethod, setUploadMethod] = useState<'BUILDER' | 'DOCX_CSV' | 'PDF_SPLIT'>('BUILDER');
  const [newTitle, setNewTitle] = useState('');
  const [newCourseCode, setNewCourseCode] = useState('');
  const [newQuizCode, setNewQuizCode] = useState('');
  const [newStartLocal, setNewStartLocal] = useState(() =>
    new Date(Date.now() + 2 * 60 * 1000 - new Date().getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16)
  );
  const [newEndLocal, setNewEndLocal] = useState(() =>
    new Date(Date.now() + 92 * 60 * 1000 - new Date().getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16)
  );
  const [newManualStart, setNewManualStart] = useState(false);
  const [newDurationMins, setNewDurationMins] = useState(90);
  const [newRosterText, setNewRosterText] = useState('');
  const [newShuffle, setNewShuffle] = useState(true);
  const [newSebRequired, setNewSebRequired] = useState(false);
  const [newSebHash, setNewSebHash] = useState('');
  const [newPdfUrl, setNewPdfUrl] = useState<string | null>(null);
  const [newPdfBoxes, setNewPdfBoxes] = useState(5);
  const [draftQuestions, setDraftQuestions] = useState<QuestionDraft[]>([
    { prompt: '', question_type: 'ESSAY', options: [], correct_option: null, marks: 20 },
  ]);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Grading local edits
  const [gradeInputs, setGradeInputs] = useState<Record<string, { marks: string; feedback: string }>>(
    {}
  );
  const [gradeSavedMsg, setGradeSavedMsg] = useState<string | null>(null);

  const socketRef = useRef<Socket | null>(null);

  const updateOffset = useCallback((serverUtc?: string) => {
    if (!serverUtc) return;
    const ms = Date.parse(serverUtc);
    if (!Number.isNaN(ms)) {
      setServerOffsetMs(ms - Date.now());
    }
  }, []);

  const loadExamsList = useCallback(
    async (authToken: string) => {
      const data = await apiFetch<{ exams: ExamSummary[]; server_time_utc: string }>(
        '/api/examiner/exams',
        { headers: { 'x-examiner-token': authToken } }
      );
      updateOffset(data.server_time_utc);
      setExams(data.exams);
      setSelectedExamId((prev) => {
        if (prev && data.exams.some((e) => e.id === prev)) return prev;
        return data.exams[0]?.id || null;
      });
    },
    [updateOffset]
  );

  const loadExamDashboard = useCallback(
    async (authToken: string, examId: string) => {
      const data = await apiFetch<DashboardPayload>(`/api/examiner/exams/${examId}/dashboard`, {
        headers: { 'x-examiner-token': authToken },
      });
      updateOffset(data.server_time_utc);
      setDashboard(data);
      setSelectedAttemptId((prev) => {
        if (prev && data.attempts.some((a) => a.id === prev)) return prev;
        return data.attempts[0]?.id || null;
      });
    },
    [updateOffset]
  );

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      const resp = await apiFetch<{ token: string; server_time_utc: string }>('/api/examiner/login', {
        method: 'POST',
        body: JSON.stringify({ passcode: passcodeInput }),
      });
      sessionStorage.setItem('examiner_token', resp.token);
      setToken(resp.token);
      updateOffset(resp.server_time_utc);
    } catch (err) {
      setAuthError((err as Error).message);
    }
  };

  useEffect(() => {
    if (!token) return;
    void loadExamsList(token).catch(() => {
      sessionStorage.removeItem('examiner_token');
      setToken(null);
    });
  }, [token, loadExamsList]);

  useEffect(() => {
    if (!token || !selectedExamId) {
      setDashboard(null);
      return;
    }
    void loadExamDashboard(token, selectedExamId);
  }, [token, selectedExamId, loadExamDashboard]);

  // Socket.IO live dashboard subscription
  useEffect(() => {
    if (!token) return;
    const sock = io(API_BASE || window.location.origin, {
      transports: ['websocket', 'polling'],
    });
    socketRef.current = sock;

    sock.on('connect', () => {
      sock.emit('examiner:join', { token, examId: selectedExamId || undefined });
    });

    sock.on(
      'dashboard:attempt_updated',
      (payload: { exam_id: string; attempt: EnrichedAttempt; server_time_utc: string }) => {
        updateOffset(payload.server_time_utc);
        if (payload.exam_id === selectedExamId) {
          setDashboard((prev) => {
            if (!prev) return prev;
            const exists = prev.attempts.some((a) => a.id === payload.attempt.id);
            const nextAttempts = exists
              ? prev.attempts.map((a) => (a.id === payload.attempt.id ? payload.attempt : a))
              : [...prev.attempts, payload.attempt];
            return { ...prev, attempts: nextAttempts };
          });
          setSelectedAttemptId((prev) => prev || payload.attempt.id);
        }
        void loadExamsList(token);
      }
    );

    sock.on(
      'dashboard:answer_updated',
      (payload: { exam_id: string; attempt_id: string; answer: AnswerRecord }) => {
        if (payload.exam_id !== selectedExamId) return;
        setDashboard((prev) => {
          if (!prev) return prev;
          const existingList = prev.answersByAttempt[payload.attempt_id] || [];
          const hasQ = existingList.some((x) => x.question_id === payload.answer.question_id);
          const updatedList = hasQ
            ? existingList.map((x) =>
                x.question_id === payload.answer.question_id ? payload.answer : x
              )
            : [...existingList, payload.answer];
          return {
            ...prev,
            answersByAttempt: {
              ...prev.answersByAttempt,
              [payload.attempt_id]: updatedList,
            },
          };
        });
      }
    );

    sock.on('dashboard:audit_added', (payload: AuditLogRecord) => {
      if (payload.exam_id !== selectedExamId) return;
      setDashboard((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          auditLogs: [payload, ...prev.auditLogs.filter((l) => l.id !== payload.id)],
        };
      });
    });

    sock.on('examiners:summary_tick', () => {
      void loadExamsList(token);
    });

    return () => {
      sock.disconnect();
      socketRef.current = null;
    };
  }, [token, selectedExamId, loadExamsList, updateOffset]);

  useEffect(() => {
    if (socketRef.current?.connected && token && selectedExamId) {
      socketRef.current.emit('examiner:join', { token, examId: selectedExamId });
    }
  }, [token, selectedExamId]);

  useEffect(() => {
    const t = setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const authoritativeNowMs = nowTickMs + serverOffsetMs;

  const selectedAttempt = useMemo(
    () => dashboard?.attempts.find((a) => a.id === selectedAttemptId) || null,
    [dashboard, selectedAttemptId]
  );

  useEffect(() => {
    if (!dashboard || !selectedAttemptId) return;
    const grades = dashboard.gradesByAttempt[selectedAttemptId] || [];
    const map: Record<string, { marks: string; feedback: string }> = {};
    for (const g of grades) {
      map[g.question_id] = { marks: String(g.awarded_marks), feedback: g.feedback };
    }
    setGradeInputs(map);
  }, [dashboard, selectedAttemptId]);

  // Examiner Real-Time Actions
  const approveBreak = (attemptId: string, pauseTimer: boolean) => {
    socketRef.current?.emit('examiner:approve_break', {
      attemptId,
      pauseTimer,
      allowClose: allowBreakWindowClose,
    });
  };

  const endBreak = (attemptId: string) => {
    socketRef.current?.emit('examiner:end_break', { attemptId });
  };

  const approveReentry = (attemptId: string, bonusSeconds: number) => {
    socketRef.current?.emit('examiner:approve_reentry', { attemptId, bonusSeconds });
  };

  const markPaperSwitch = (attemptId: string) => {
    socketRef.current?.emit('examiner:mark_paper_switch', { attemptId });
  };

  const resumeFromPaperToPc = (
    attemptId: string,
    compensateElapsed: boolean,
    bonusSeconds = 0
  ) => {
    socketRef.current?.emit('examiner:resume_from_paper', {
      attemptId,
      compensateElapsed,
      bonusSeconds,
    });
  };

  // Week 2 Examiner HTTP Controls
  const handleRoomPinAction = async (action: 'generate' | 'clear') => {
    if (!token || !dashboard) return;
    await apiFetch(`/api/examiner/exams/${dashboard.exam.id}/room-pin`, {
      method: 'POST',
      headers: { 'x-examiner-token': token },
      body: JSON.stringify({ action }),
    });
    await loadExamDashboard(token, dashboard.exam.id);
  };

  const handleExtendTime = async (minutes: number, attemptId?: string) => {
    if (!token || !dashboard) return;
    await apiFetch(`/api/examiner/exams/${dashboard.exam.id}/extend-time`, {
      method: 'POST',
      headers: { 'x-examiner-token': token },
      body: JSON.stringify({ minutes, attemptId }),
    });
    await loadExamDashboard(token, dashboard.exam.id);
  };

  const handleStartExamNow = async () => {
    if (!token || !dashboard) return;
    await apiFetch(`/api/examiner/exams/${dashboard.exam.id}/start-now`, {
      method: 'POST',
      headers: { 'x-examiner-token': token },
    });
    await loadExamDashboard(token, dashboard.exam.id);
    await loadExamsList(token);
  };

  const handleEndExamNow = async () => {
    if (!token || !dashboard) return;
    if (
      !window.confirm(
        `End "${dashboard.exam.title}" right now and submit all active student scripts?`
      )
    ) {
      return;
    }
    await apiFetch(`/api/examiner/exams/${dashboard.exam.id}/end-now`, {
      method: 'POST',
      headers: { 'x-examiner-token': token },
    });
    await loadExamDashboard(token, dashboard.exam.id);
    await loadExamsList(token);
  };

  const handleSaveSettings = async (params: {
    seb_required?: boolean;
    seb_config_key_hash?: string | null;
    shuffle_questions?: boolean;
  }) => {
    if (!token || !dashboard) return;
    await apiFetch(`/api/examiner/exams/${dashboard.exam.id}/settings`, {
      method: 'PATCH',
      headers: { 'x-examiner-token': token },
      body: JSON.stringify(params),
    });
    await loadExamDashboard(token, dashboard.exam.id);
  };

  const handleDeleteExam = async () => {
    if (!token || !dashboard) return;
    if (
      !window.confirm(
        `Delete examination "${dashboard.exam.title}" (${dashboard.exam.quiz_code}) and all its records?`
      )
    ) {
      return;
    }
    await apiFetch(`/api/examiner/exams/${dashboard.exam.id}`, {
      method: 'DELETE',
      headers: { 'x-examiner-token': token },
    });
    setSelectedExamId(null);
    await loadExamsList(token);
  };

  const handleSaveGrade = async (questionId: string) => {
    if (!token || !selectedAttemptId || !selectedExamId) return;
    const entry = gradeInputs[questionId] || { marks: '0', feedback: '' };
    await apiFetch('/api/examiner/grades', {
      method: 'POST',
      headers: { 'x-examiner-token': token },
      body: JSON.stringify({
        attemptId: selectedAttemptId,
        questionId,
        awardedMarks: Number(entry.marks) || 0,
        feedback: entry.feedback,
      }),
    });
    setGradeSavedMsg('Grade saved');
    setTimeout(() => setGradeSavedMsg(null), 2000);
    await loadExamDashboard(token, selectedExamId);
  };

  const handleDocxOrCsvSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !token) return;
    setCreateError(null);
    const form = new FormData();
    form.append('file', file);
    try {
      const resp = await apiFetch<{ questions: QuestionDraft[] }>('/api/examiner/parse-upload', {
        method: 'POST',
        headers: { 'x-examiner-token': token },
        body: form,
      });
      if (resp.questions.length === 0) {
        setCreateError('No questions detected in file.');
        return;
      }
      setDraftQuestions(
        resp.questions.map((q) => ({
          prompt: q.prompt,
          question_type: q.question_type,
          options: q.options || [],
          correct_option: q.correct_option || null,
          marks: q.marks || 10,
        }))
      );
    } catch (err) {
      setCreateError((err as Error).message);
    }
  };

  const handlePdfSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !token) return;
    setCreateError(null);
    const form = new FormData();
    form.append('pdf', file);
    try {
      const resp = await apiFetch<{ pdf_url: string }>('/api/examiner/upload-pdf', {
        method: 'POST',
        headers: { 'x-examiner-token': token },
        body: form,
      });
      setNewPdfUrl(resp.pdf_url);
    } catch (err) {
      setCreateError((err as Error).message);
    }
  };

  const handleCreateExam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setCreateError(null);
    setCreating(true);
    try {
      const question_mode: QuestionMode = uploadMethod === 'PDF_SPLIT' ? 'PDF_SPLIT' : 'STRUCTURED';
      if (question_mode === 'PDF_SPLIT' && !newPdfUrl) {
        throw new Error('Please upload the Exam PDF file first.');
      }

      const cleanedQuestions =
        question_mode === 'PDF_SPLIT'
          ? []
          : draftQuestions.filter((q) => q.prompt.trim().length > 0);

      const allowedIds = newRosterText
        .split(/[\n,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const created = await apiFetch<{ exam: ExamSummary }>('/api/examiner/exams', {
        method: 'POST',
        headers: { 'x-examiner-token': token },
        body: JSON.stringify({
          title: newTitle,
          course_code: newCourseCode || 'COURSE',
          quiz_code: newQuizCode,
          question_mode,
          pdf_url: newPdfUrl,
          pdf_answer_boxes: newPdfBoxes,
          start_time_utc: newManualStart ? undefined : new Date(newStartLocal).toISOString(),
          end_time_utc: newManualStart ? undefined : new Date(newEndLocal).toISOString(),
          manual_start: newManualStart,
          duration_minutes: newDurationMins,
          allowed_student_ids: allowedIds,
          shuffle_questions: newShuffle,
          seb_required: newSebRequired,
          seb_config_key_hash: newSebHash || null,
          questions: cleanedQuestions,
        }),
      });

      setShowCreateModal(false);
      setNewTitle('');
      setNewQuizCode('');
      await loadExamsList(token);
      setSelectedExamId(created.exam.id);
    } catch (err) {
      setCreateError((err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  // Filtered audit logs
  const filteredAuditLogs = useMemo(() => {
    if (!dashboard) return [];
    return dashboard.auditLogs.filter((log) => {
      if (auditStudentFilter !== 'ALL' && (log.student_id || 'SYSTEM') !== auditStudentFilter) {
        return false;
      }
      if (auditCategoryFilter === 'SECURITY') {
        return (
          log.event_type.includes('BLOCKED') ||
          log.event_type.includes('BLUR') ||
          log.event_type.includes('HIDDEN') ||
          log.event_type.includes('FULLSCREEN') ||
          log.event_type.includes('BURST') ||
          log.event_type.includes('TAMPERED') ||
          log.event_type.includes('PIN_FAILED')
        );
      }
      if (auditCategoryFilter === 'BREAK_PAPER') {
        return log.event_type.includes('BREAK') || log.event_type.includes('PAPER');
      }
      if (auditCategoryFilter === 'SESSION') {
        return (
          log.event_type.includes('LOGIN') ||
          log.event_type.includes('SUBMIT') ||
          log.event_type.includes('REENTRY') ||
          log.event_type.includes('OFFLINE')
        );
      }
      return true;
    });
  }, [dashboard, auditStudentFilter, auditCategoryFilter]);

  const distinctIps = useMemo(() => {
    if (!dashboard) return 0;
    return new Set(dashboard.attempts.map((a) => a.client_ip || 'unknown')).size;
  }, [dashboard]);

  // -------------------------------------------------------------------------
  // Examiner Login Screen
  // -------------------------------------------------------------------------
  if (!token) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col justify-between p-6">
        <div className="flex justify-between items-center max-w-5xl w-full mx-auto">
          <div className="flex items-center gap-2 text-slate-900 font-semibold text-lg">
            <Shield className="w-5 h-5 text-slate-800" />
            <span>Examiner Control Dashboard</span>
          </div>
          <button
            type="button"
            onClick={onSwitchToStudent}
            className="text-sm text-slate-600 hover:text-slate-900 underline cursor-pointer"
          >
            &larr; Student Exam Sign-In
          </button>
        </div>

        <div className="max-w-md w-full mx-auto bg-white border border-slate-300 rounded-md p-7">
          <h1 className="text-xl font-bold text-slate-900 mb-1">Examiner Sign-In</h1>
          <p className="text-sm text-slate-600 mb-5">
            Sign in to upload exams, download locked-down exam files, display Classroom PINs, watch
            student answers live, and export graded scripts.
          </p>

          {authError && (
            <div className="mb-4 p-3 bg-red-50 border border-red-300 text-red-800 text-sm rounded-sm">
              {authError}
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-800 mb-1">
                Examiner Passcode
              </label>
              <input
                type="password"
                required
                value={passcodeInput}
                onChange={(e) => setPasscodeInput(e.target.value)}
                placeholder="Enter examiner passcode"
                className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm focus:outline-none focus:border-slate-900"
              />
              <p className="text-xs text-slate-500 mt-1">
                Local default passcode: <code className="bg-slate-100 px-1">examiner2027</code>
              </p>
            </div>
            <button
              type="submit"
              className="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium rounded-sm cursor-pointer"
            >
              Open Live Dashboard
            </button>
          </form>
        </div>

        <div className="text-center text-xs text-slate-500">
          Secure Examiner Access &bull; Complete Exam Activity Record
        </div>
      </div>
    );
  }

  const examsWithAlerts = exams.filter((e) => (e.alert_count || 0) > 0);

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      {/* Top Header */}
      <header className="bg-slate-900 text-white px-6 py-3 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Shield className="w-5 h-5 text-slate-300" />
          <div>
            <div className="font-bold text-sm">Examiner Live Control Center</div>
            <div className="text-xs text-slate-400 font-mono">
              Official Exam Clock: {new Date(authoritativeNowMs).toLocaleTimeString()}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setShowCreateModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-white text-slate-900 hover:bg-slate-100 text-xs font-semibold rounded-sm cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            New Exam / Upload Questions
          </button>
          <button
            type="button"
            onClick={onSwitchToStudent}
            className="px-3 py-1.5 border border-slate-600 hover:bg-slate-800 text-xs rounded-sm cursor-pointer"
          >
            Student View
          </button>
          <button
            type="button"
            onClick={() => {
              sessionStorage.removeItem('examiner_token');
              setToken(null);
            }}
            className="px-3 py-1.5 border border-slate-600 hover:bg-slate-800 text-xs rounded-sm cursor-pointer"
          >
            Sign Out
          </button>
        </div>
      </header>

      {/* Global Cross-Class Urgent Alert Bar */}
      {examsWithAlerts.length > 0 && (
        <div className="bg-amber-100 border-b border-amber-300 px-6 py-2 flex flex-wrap items-center gap-4 text-xs text-amber-950">
          <span className="font-bold inline-flex items-center gap-1">
            <AlertCircle className="w-4 h-4 text-amber-800" />
            Active Attention Needed:
          </span>
          {examsWithAlerts.map((ex) => (
            <button
              key={ex.id}
              type="button"
              onClick={() => {
                setSelectedExamId(ex.id);
                setActiveSubTab('students');
              }}
              className="px-2.5 py-1 bg-amber-200 hover:bg-amber-300 border border-amber-400 rounded-sm font-medium cursor-pointer"
            >
              {ex.quiz_code}: {ex.break_requests ? `${ex.break_requests} break req ` : ''}
              {ex.reentry_requests ? `${ex.reentry_requests} re-entry ` : ''}
              {ex.paper_return_requests ? `${ex.paper_return_requests} return-to-PC ` : ''}
              {ex.offline_count ? `${ex.offline_count} offline` : ''}
            </button>
          ))}
        </div>
      )}

      {/* Multi-Class Concurrent Exam Tabs */}
      <div className="bg-white border-b border-slate-300 px-6 flex items-center gap-2 overflow-x-auto">
        {exams.map((ex) => {
          const active = ex.id === selectedExamId;
          return (
            <button
              key={ex.id}
              type="button"
              onClick={() => setSelectedExamId(ex.id)}
              className={`px-4 py-3 text-xs font-semibold border-b-2 whitespace-nowrap flex items-center gap-2 cursor-pointer ${
                active
                  ? 'border-slate-900 text-slate-900 bg-slate-50'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <span className="font-mono">{ex.quiz_code}</span>
              <span className="text-slate-500 font-normal">({ex.student_count || 0} students)</span>
              {(ex.alert_count || 0) > 0 && (
                <span className="px-1.5 py-0.5 bg-amber-600 text-white text-[10px] rounded-full">
                  {ex.alert_count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Selected Exam Dashboard Body */}
      {dashboard ? (
        <div className="flex-1 flex flex-col p-6 max-w-7xl w-full mx-auto space-y-5">
          {/* Exam Overview + Whiteboard Room PIN + Class Time Extension Bar */}
          <div className="bg-white border border-slate-300 rounded-md p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2 py-0.5 bg-slate-900 text-white text-xs font-mono font-bold rounded-sm">
                    Quiz Code: {dashboard.exam.quiz_code}
                  </span>
                  <span className="text-xs text-slate-500 font-mono">
                    {dashboard.exam.course_code} &bull; {dashboard.questions.length} Questions &bull;{' '}
                    {dashboard.exam.question_mode === 'PDF_SPLIT' ? 'PDF Side-by-Side' : 'Typed Questions'}
                  </span>
                  {dashboard.exam.seb_required && (
                    <span className="px-2 py-0.5 bg-emerald-100 border border-emerald-400 text-emerald-900 text-xs font-medium rounded-sm">
                      Exam Browser Lock Active
                    </span>
                  )}
                  {dashboard.exam.shuffle_questions && (
                    <span className="px-2 py-0.5 bg-slate-100 border border-slate-300 text-slate-700 text-xs rounded-sm">
                      Questions &amp; Options Shuffled
                    </span>
                  )}
                </div>
                <h2 className="text-lg font-bold text-slate-900 mt-1">{dashboard.exam.title}</h2>
                <div className="text-xs text-slate-600">
                  {dashboard.exam.manual_start && !dashboard.exam.is_started ? (
                    <span className="text-amber-800 font-semibold">
                      Waiting for Examiner to Start ({dashboard.exam.duration_minutes || 90} min)
                    </span>
                  ) : (
                    <>
                      Scheduled Window: {new Date(dashboard.exam.start_time_utc).toLocaleString()}{' '}
                      &rarr; {new Date(dashboard.exam.end_time_utc).toLocaleString()}
                    </>
                  )}{' '}
                  &bull; <strong>Headcount:</strong> {dashboard.attempts.length} signed in (
                  {distinctIps} network connection{distinctIps === 1 ? '' : 's'})
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {dashboard.exam.manual_start && !dashboard.exam.is_started ? (
                  <button
                    type="button"
                    onClick={() => void handleStartExamNow()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-sm cursor-pointer"
                  >
                    <PlayCircle className="w-4 h-4" />
                    Start Exam Now
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleEndExamNow()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-red-400 text-red-800 hover:bg-red-50 text-xs font-medium rounded-sm cursor-pointer"
                  >
                    End Exam Now
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleExtendTime(5)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-slate-300 hover:bg-slate-100 text-xs font-medium rounded-sm cursor-pointer"
                  title="Extend global end time by 5 minutes"
                >
                  <Clock className="w-3.5 h-3.5" />
                  +5 min (Whole Class)
                </button>
                <button
                  type="button"
                  onClick={() => void loadExamDashboard(token, dashboard.exam.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 hover:bg-slate-100 text-xs font-medium rounded-sm cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh
                </button>
                <a
                  href={`${API_BASE}/api/examiner/exams/${dashboard.exam.id}/export-scripts?token=${encodeURIComponent(
                    token
                  )}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 hover:bg-slate-100 text-xs font-medium rounded-sm"
                >
                  <Printer className="w-3.5 h-3.5" />
                  All Scripts (PDF/Print)
                </a>
                <a
                  href={`${API_BASE}/api/examiner/exams/${dashboard.exam.id}/export-csv?token=${encodeURIComponent(
                    token
                  )}`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium rounded-sm"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  Export Gradebook (.csv)
                </a>
              </div>
            </div>

            {/* Live Whiteboard Classroom PIN Strip */}
            <div className="pt-2.5 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-slate-700" />
                <span className="font-semibold text-slate-800">
                  Classroom PIN (Write on Board — Stops Remote Logins):
                </span>
                {dashboard.exam.room_pin ? (
                  <span className="px-2.5 py-0.5 bg-amber-100 border border-amber-400 text-amber-950 font-mono font-bold text-sm rounded-sm tracking-widest">
                    {dashboard.exam.room_pin}
                  </span>
                ) : (
                  <span className="text-slate-500">Disabled (Quiz Code only)</span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleRoomPinAction('generate')}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-white font-medium rounded-sm cursor-pointer"
                >
                  {dashboard.exam.room_pin ? 'Rotate 4-Digit PIN' : 'Activate 4-Digit Whiteboard PIN'}
                </button>
                {dashboard.exam.room_pin && (
                  <button
                    type="button"
                    onClick={() => void handleRoomPinAction('clear')}
                    className="px-2.5 py-1 border border-slate-300 hover:bg-slate-100 text-slate-700 rounded-sm cursor-pointer"
                  >
                    Disable PIN
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Sub-navigation */}
          <div className="flex items-center gap-2 border-b border-slate-300">
            <button
              type="button"
              onClick={() => setActiveSubTab('students')}
              className={`px-4 py-2 text-xs font-semibold border-b-2 cursor-pointer ${
                activeSubTab === 'students'
                  ? 'border-slate-900 text-slate-900'
                  : 'border-transparent text-slate-600'
              }`}
            >
              Live Students &amp; Answers ({dashboard.attempts.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('questions')}
              className={`px-4 py-2 text-xs font-semibold border-b-2 cursor-pointer ${
                activeSubTab === 'questions'
                  ? 'border-slate-900 text-slate-900'
                  : 'border-transparent text-slate-600'
              }`}
            >
              Questions ({dashboard.questions.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('audit')}
              className={`px-4 py-2 text-xs font-semibold border-b-2 cursor-pointer ${
                activeSubTab === 'audit'
                  ? 'border-slate-900 text-slate-900'
                  : 'border-transparent text-slate-600'
              }`}
            >
              Activity &amp; Security Log ({dashboard.auditLogs.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('settings')}
              className={`px-4 py-2 text-xs font-semibold border-b-2 cursor-pointer ${
                activeSubTab === 'settings'
                  ? 'border-slate-900 text-slate-900'
                  : 'border-transparent text-slate-600'
              }`}
            >
              Exam Lock &amp; Settings
            </button>
          </div>

          {/* SUB-TAB 1: Live Student Grid + Live Answer Stream */}
          {activeSubTab === 'students' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Left Column: 30-Student Grid */}
              <div className="lg:col-span-5 space-y-2.5">
                {dashboard.attempts.length === 0 ? (
                  <div className="bg-white border border-slate-300 rounded-md p-8 text-center text-sm text-slate-600">
                    <Users className="w-8 h-8 text-slate-400 mx-auto mb-2" />
                    No students have logged in yet. Share Quiz Code{' '}
                    <strong className="font-mono">{dashboard.exam.quiz_code}</strong>
                    {dashboard.exam.room_pin ? (
                      <>
                        {' '}
                        and Whiteboard PIN{' '}
                        <strong className="font-mono">{dashboard.exam.room_pin}</strong>
                      </>
                    ) : null}{' '}
                    with the class.
                  </div>
                ) : (
                  dashboard.attempts.map((a) => {
                    const studentAnswers = (dashboard.answersByAttempt[a.id] || []).filter(
                      (ans) => ans.answer_text.trim().length > 0
                    );
                    const liveRemaining =
                      a.status === 'ON_BREAK' && a.break_paused_timer
                        ? a.remaining_seconds
                        : Math.max(
                            0,
                            Math.ceil((Date.parse(a.effective_end_utc) - authoritativeNowMs) / 1000)
                          );
                    const isSelected = a.id === selectedAttemptId;
                    const needsAction =
                      a.status === 'BREAK_REQUESTED' ||
                      a.status === 'REENTRY_PENDING' ||
                      (a.status === 'SWITCHED_TO_PAPER' && Boolean(a.paper_return_requested));

                    return (
                      <div
                        key={a.id}
                        onClick={() => setSelectedAttemptId(a.id)}
                        className={`p-3.5 rounded-md border cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-slate-900 text-white border-slate-900'
                            : needsAction
                            ? 'bg-amber-50 border-amber-500 text-slate-900'
                            : 'bg-white border-slate-300 hover:bg-slate-100 text-slate-900'
                        }`}
                      >
                        <div className="flex items-center justify-between mb-1">
                          <div className="flex items-center gap-2">
                            <span
                              className={`w-2.5 h-2.5 rounded-full ${
                                a.is_online ? 'bg-emerald-500' : 'bg-red-500'
                              }`}
                              title={a.is_online ? 'Online' : 'Offline'}
                            />
                            <span className="font-mono font-bold text-sm">{a.student_id}</span>
                            <span
                              className={`text-xs ${
                                isSelected ? 'text-slate-300' : 'text-slate-600'
                              }`}
                            >
                              {a.student_name}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            {(a.security_flags || 0) > 0 && (
                              <span
                                className="text-[10px] font-mono px-1.5 py-0.5 rounded-sm bg-red-600 text-white font-bold"
                                title="Alerts recorded (leaving exam window, copy/paste attempt, or sudden text jump)"
                              >
                                ! {a.security_flags}
                              </span>
                            )}
                            <span
                              className={`text-[11px] font-mono px-2 py-0.5 rounded-sm font-semibold ${
                                a.status === 'BREAK_REQUESTED' ||
                                a.status === 'REENTRY_PENDING' ||
                                (a.status === 'SWITCHED_TO_PAPER' && a.paper_return_requested)
                                  ? 'bg-amber-500 text-slate-950'
                                  : a.status === 'ON_BREAK'
                                  ? 'bg-blue-600 text-white'
                                  : a.status === 'SUBMITTED'
                                  ? 'bg-emerald-700 text-white'
                                  : a.status === 'SWITCHED_TO_PAPER'
                                  ? 'bg-purple-700 text-white'
                                  : isSelected
                                  ? 'bg-slate-700 text-slate-100'
                                  : 'bg-slate-200 text-slate-800'
                              }`}
                            >
                              {a.status === 'SWITCHED_TO_PAPER' && a.paper_return_requested
                                ? 'WANTS COMPUTER'
                                : a.status}
                            </span>
                          </div>
                        </div>

                        <div
                          className={`flex items-center justify-between text-xs ${
                            isSelected ? 'text-slate-300' : 'text-slate-600'
                          }`}
                        >
                          <span>
                            Answered: {studentAnswers.length}/{dashboard.questions.length} &bull;{' '}
                            Network: <span className="font-mono">{a.client_ip || 'local'}</span>
                          </span>
                          <span className="font-mono">
                            {a.status === 'SUBMITTED'
                              ? 'Done'
                              : `Left: ${formatCountdown(liveRemaining)}`}
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Right Column: Selected Student Controls, Live Answers & Inline Grading */}
              <div className="lg:col-span-7">
                {selectedAttempt ? (
                  <div className="bg-white border border-slate-300 rounded-md p-5 space-y-5">
                    <div className="border-b border-slate-200 pb-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h3 className="text-base font-bold text-slate-900">
                            {selectedAttempt.student_id} — {selectedAttempt.student_name}
                          </h3>
                          <div className="text-xs text-slate-600">
                            Connection:{' '}
                            <strong
                              className={
                                selectedAttempt.is_online ? 'text-emerald-700' : 'text-red-700'
                              }
                            >
                              {selectedAttempt.is_online ? 'Online (Live Sync)' : 'Offline'}
                            </strong>{' '}
                            &bull; Network: <code className="font-mono">{selectedAttempt.client_ip}</code>{' '}
                            &bull; Alerts:{' '}
                            <strong
                              className={
                                (selectedAttempt.security_flags || 0) > 0
                                  ? 'text-red-700'
                                  : 'text-slate-700'
                              }
                            >
                              {selectedAttempt.security_flags || 0}
                            </strong>
                            {selectedAttempt.paper_verification_code
                              ? ` • Paper Code: ${selectedAttempt.paper_verification_code}`
                              : ''}
                          </div>
                        </div>

                        <div className="flex items-center gap-2">
                          {gradeSavedMsg && (
                            <span className="text-xs text-emerald-700 font-semibold flex items-center gap-1">
                              <CheckCircle className="w-3.5 h-3.5" /> {gradeSavedMsg}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleExtendTime(5, selectedAttempt.id)}
                            className="px-2.5 py-1 border border-slate-300 hover:bg-slate-100 text-xs font-medium rounded-sm cursor-pointer"
                          >
                            +5 min (Student)
                          </button>
                          <a
                            href={`${API_BASE}/api/examiner/exams/${dashboard.exam.id}/export-scripts?attemptId=${encodeURIComponent(
                              selectedAttempt.id
                            )}&token=${encodeURIComponent(token)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 px-2.5 py-1 border border-slate-300 hover:bg-slate-100 text-xs font-medium rounded-sm"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            Print Script
                          </a>
                        </div>
                      </div>

                      {/* Examiner Break / Re-Entry / Paper Action Toolbar */}
                      <div className="p-3 bg-slate-50 border border-slate-200 rounded-sm space-y-2.5">
                        <div className="text-xs font-semibold text-slate-700">
                          Examiner Window &amp; Timer Controls
                        </div>

                        {selectedAttempt.status === 'REENTRY_PENDING' && (
                          <div className="p-2.5 bg-amber-50 border border-amber-400 rounded-sm flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs text-amber-950 font-medium">
                              Student requested re-entry (after crash/restart or second login):
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => approveReentry(selectedAttempt.id, 0)}
                                className="px-2.5 py-1 bg-slate-900 text-white text-xs font-semibold rounded-sm cursor-pointer"
                              >
                                Approve Re-Entry (+0m)
                              </button>
                              <button
                                type="button"
                                onClick={() => approveReentry(selectedAttempt.id, 120)}
                                className="px-2.5 py-1 bg-emerald-700 text-white text-xs font-semibold rounded-sm cursor-pointer"
                              >
                                Approve (+2m Lost Time)
                              </button>
                            </div>
                          </div>
                        )}

                        {selectedAttempt.status === 'SWITCHED_TO_PAPER' && (
                          <div className="p-3 bg-purple-50 border border-purple-300 rounded-sm space-y-2.5">
                            <div className="text-xs text-purple-950">
                              <strong>Currently on Paper</strong> (Code:{' '}
                              <code className="font-mono">
                                {selectedAttempt.paper_verification_code || 'N/A'}
                              </code>
                              ).{' '}
                              {selectedAttempt.paper_return_requested ? (
                                <strong className="text-amber-800">
                                  Student requested permission to return to PC.
                                </strong>
                              ) : (
                                'As examiner, you may return this student back to typing on their PC:'
                              )}
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => resumeFromPaperToPc(selectedAttempt.id, false, 0)}
                                className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-sm cursor-pointer"
                              >
                                Allow Return to PC (Keep Original Timer)
                              </button>
                              <button
                                type="button"
                                onClick={() => resumeFromPaperToPc(selectedAttempt.id, true, 0)}
                                className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-sm cursor-pointer"
                              >
                                Allow Return to PC (Compensate Outage/Paper Time)
                              </button>
                              <button
                                type="button"
                                onClick={() => resumeFromPaperToPc(selectedAttempt.id, false, 300)}
                                className="px-3 py-1.5 border border-slate-400 bg-white hover:bg-slate-100 text-slate-900 text-xs font-semibold rounded-sm cursor-pointer"
                              >
                                Allow Return to PC (+5m Bonus)
                              </button>
                            </div>
                          </div>
                        )}

                        {selectedAttempt.status === 'ON_BREAK' ? (
                          <div className="flex items-center justify-between">
                            <span className="text-xs text-blue-900 font-medium">
                              Student is currently on break (
                              {selectedAttempt.break_paused_timer
                                ? 'Timer PAUSED'
                                : 'Timer RUNNING'}
                              ).
                            </span>
                            <button
                              type="button"
                              onClick={() => endBreak(selectedAttempt.id)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold rounded-sm cursor-pointer"
                            >
                              <PlayCircle className="w-4 h-4" />
                              End Break &amp; Resume Exam
                            </button>
                          </div>
                        ) : (
                          selectedAttempt.status !== 'SUBMITTED' &&
                          selectedAttempt.status !== 'SWITCHED_TO_PAPER' && (
                            <div className="space-y-2">
                              <div className="flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  onClick={() => approveBreak(selectedAttempt.id, true)}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium rounded-sm cursor-pointer"
                                >
                                  <PauseCircle className="w-3.5 h-3.5" />
                                  Allow Break (Pause Timer)
                                </button>
                                <button
                                  type="button"
                                  onClick={() => approveBreak(selectedAttempt.id, false)}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-400 hover:bg-slate-200 text-slate-900 text-xs font-medium rounded-sm cursor-pointer"
                                >
                                  <PlayCircle className="w-3.5 h-3.5" />
                                  Allow Break (Let Time Run)
                                </button>
                                <button
                                  type="button"
                                  onClick={() => markPaperSwitch(selectedAttempt.id)}
                                  className="px-3 py-1.5 border border-amber-500 text-amber-900 hover:bg-amber-50 text-xs font-medium rounded-sm cursor-pointer"
                                >
                                  Mark Switched to Paper
                                </button>
                              </div>
                              <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={allowBreakWindowClose}
                                  onChange={(e) => setAllowBreakWindowClose(e.target.checked)}
                                />
                                <span>
                                  Also permit closing Safe Exam Browser window during break (otherwise
                                  locks screen with privacy overlay)
                                </span>
                              </label>
                            </div>
                          )
                        )}
                      </div>
                    </div>

                    {/* Live Synced Answers & Inline Grading */}
                    <div className="space-y-4">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                        Live Student Script (Auto-Updates in Real Time)
                      </h4>

                      {dashboard.questions.map((q) => {
                        const ans = (dashboard.answersByAttempt[selectedAttempt.id] || []).find(
                          (x) => x.question_id === q.id
                        );
                        const gInput = gradeInputs[q.id] || { marks: '', feedback: '' };

                        return (
                          <div key={q.id} className="border border-slate-200 rounded-sm p-4 space-y-2.5">
                            <div className="flex justify-between items-start gap-2">
                              <div className="text-xs font-semibold text-slate-800">
                                Q{q.order_index}. {q.prompt}
                              </div>
                              <span className="text-xs font-mono text-slate-500 whitespace-nowrap">
                                {q.marks} pts
                              </span>
                            </div>

                            <div className="p-3 bg-slate-50 border-l-2 border-slate-700 text-sm text-slate-900 whitespace-pre-wrap font-serif min-h-[3rem]">
                              {ans && ans.answer_text.trim() ? (
                                ans.answer_text
                              ) : (
                                <span className="text-slate-400 italic font-sans text-xs">
                                  No response written yet...
                                </span>
                              )}
                            </div>

                            {ans && (
                              <div className="text-[11px] text-slate-400 font-mono">
                                Saved version #{ans.revision} &bull; Received at{' '}
                                {new Date(ans.server_updated_at).toLocaleTimeString()}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center gap-2 pt-1">
                              <input
                                type="number"
                                step="0.5"
                                min={0}
                                max={q.marks}
                                placeholder={`Score / ${q.marks}`}
                                value={gInput.marks}
                                onChange={(e) =>
                                  setGradeInputs((prev) => ({
                                    ...prev,
                                    [q.id]: { ...gInput, marks: e.target.value },
                                  }))
                                }
                                className="w-28 px-2.5 py-1 border border-slate-300 rounded-sm text-xs"
                              />
                              <input
                                type="text"
                                placeholder="Examiner feedback / note"
                                value={gInput.feedback}
                                onChange={(e) =>
                                  setGradeInputs((prev) => ({
                                    ...prev,
                                    [q.id]: { ...gInput, feedback: e.target.value },
                                  }))
                                }
                                className="flex-1 min-w-[160px] px-2.5 py-1 border border-slate-300 rounded-sm text-xs"
                              />
                              <button
                                type="button"
                                onClick={() => void handleSaveGrade(q.id)}
                                className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-white text-xs rounded-sm cursor-pointer"
                              >
                                Save Score
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="bg-white border border-slate-300 rounded-md p-8 text-center text-sm text-slate-500">
                    Select a student on the left to inspect live answers, approve breaks, or grade.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SUB-TAB 2: Examiner Questions Preview (Before, During & After Exam) */}
          {activeSubTab === 'questions' && (
            <div className="space-y-4">
              {dashboard.exam.question_mode === 'PDF_SPLIT' && dashboard.exam.pdf_url && (
                <div className="bg-white border border-slate-300 rounded-md overflow-hidden">
                  <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-300 flex items-center justify-between text-xs font-semibold text-slate-800">
                    <span>Uploaded Exam Paper (PDF)</span>
                    <a
                      href={`${API_BASE}${dashboard.exam.pdf_url}`}
                      target="_blank"
                      rel="noreferrer"
                      className="underline text-slate-700 hover:text-slate-950"
                    >
                      Open PDF in New Tab
                    </a>
                  </div>
                  <iframe
                    title="Examiner PDF Preview"
                    src={`${API_BASE}${dashboard.exam.pdf_url}`}
                    className="w-full h-[520px]"
                  />
                </div>
              )}

              <div className="bg-white border border-slate-300 rounded-md p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                  <h3 className="text-sm font-bold text-slate-900">
                    Exam Questions ({dashboard.questions.length})
                  </h3>
                  <span className="text-xs font-mono text-slate-600">
                    Total Marks: {dashboard.questions.reduce((sum, q) => sum + q.marks, 0)} pts
                  </span>
                </div>

                {dashboard.questions.map((q) => (
                  <div key={q.id} className="border border-slate-200 rounded-sm p-4 space-y-2 bg-slate-50">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-mono uppercase tracking-wider text-slate-600">
                        Question {q.order_index} &bull;{' '}
                        {q.question_type === 'MCQ'
                          ? 'Multiple Choice'
                          : q.question_type === 'SHORT_ANSWER'
                          ? 'Short Answer'
                          : 'Long Essay'}
                      </span>
                      <span className="text-xs font-semibold px-2 py-0.5 bg-white border border-slate-300 rounded-sm">
                        {q.marks} Marks
                      </span>
                    </div>

                    <div className="text-sm text-slate-900 font-medium whitespace-pre-wrap">
                      {q.prompt}
                    </div>

                    {q.question_type === 'MCQ' && q.options.length > 0 && (
                      <div className="space-y-1 pt-1">
                        {q.options.map((opt) => {
                          const isCorrect =
                            q.correct_option &&
                            opt.trim().toLowerCase() === q.correct_option.trim().toLowerCase();
                          return (
                            <div
                              key={opt}
                              className={`text-xs px-3 py-1.5 rounded-sm border ${
                                isCorrect
                                  ? 'bg-emerald-50 border-emerald-400 text-emerald-950 font-semibold'
                                  : 'bg-white border-slate-200 text-slate-700'
                              }`}
                            >
                              {opt} {isCorrect ? ' (Correct Answer)' : ''}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* SUB-TAB 3: Activity & Security Log */}
          {activeSubTab === 'audit' && (
            <div className="space-y-3">
              <div className="bg-white border border-slate-300 rounded-md p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs">
                  {dashboard.auditVerification?.valid !== false ? (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-emerald-50 border border-emerald-400 text-emerald-900 font-semibold rounded-sm">
                      <ShieldCheck className="w-4 h-4 text-emerald-700" />
                      Activity Record Verified — No Tampering ({dashboard.auditVerification?.checkedCount ?? dashboard.auditLogs.length}{' '}
                      events)
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-red-50 border border-red-400 text-red-900 font-semibold rounded-sm">
                      <ShieldAlert className="w-4 h-4 text-red-700" />
                      Record Verification Warning at #{dashboard.auditVerification.brokenAtId}
                    </span>
                  )}

                  <select
                    value={auditStudentFilter}
                    onChange={(e) => setAuditStudentFilter(e.target.value)}
                    className="px-2.5 py-1 border border-slate-300 rounded-sm bg-white"
                  >
                    <option value="ALL">All Students &amp; System</option>
                    <option value="SYSTEM">SYSTEM Only</option>
                    {dashboard.attempts.map((a) => (
                      <option key={a.id} value={a.student_id}>
                        {a.student_id} ({a.student_name})
                      </option>
                    ))}
                  </select>

                  <select
                    value={auditCategoryFilter}
                    onChange={(e) =>
                      setAuditCategoryFilter(
                        e.target.value as 'ALL' | 'SECURITY' | 'BREAK_PAPER' | 'SESSION'
                      )
                    }
                    className="px-2.5 py-1 border border-slate-300 rounded-sm bg-white"
                  >
                    <option value="ALL">All Event Categories</option>
                    <option value="SECURITY">Security Flags, Focus &amp; Clipboard</option>
                    <option value="BREAK_PAPER">Breaks &amp; Paper Switches</option>
                    <option value="SESSION">Logins, Re-Entries &amp; Submissions</option>
                  </select>
                </div>

                <a
                  href={`${API_BASE}/api/examiner/exams/${dashboard.exam.id}/export-audit-csv?token=${encodeURIComponent(
                    token
                  )}`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 text-white text-xs font-medium rounded-sm"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download Activity Log (.csv)
                </a>
              </div>

              <div className="bg-white border border-slate-300 rounded-md overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-100 border-b border-slate-300 text-slate-800">
                      <th className="p-3 font-semibold">Time</th>
                      <th className="p-3 font-semibold">Student ID</th>
                      <th className="p-3 font-semibold">Activity</th>
                      <th className="p-3 font-semibold">Details</th>
                      <th className="p-3 font-semibold">Verification Code</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAuditLogs.map((log) => (
                      <tr key={log.id} className="border-b border-slate-200 hover:bg-slate-50">
                        <td className="p-2.5 font-mono text-slate-600 whitespace-nowrap">
                          {log.created_at_utc}
                        </td>
                        <td className="p-2.5 font-mono font-semibold">
                          {log.student_id || 'SYSTEM'}
                        </td>
                        <td className="p-2.5 font-mono font-semibold text-slate-900">
                          {log.event_type}
                        </td>
                        <td className="p-2.5 text-slate-700">{log.details}</td>
                        <td
                          className="p-2.5 font-mono text-[11px] text-slate-500"
                          title={log.entry_hash || ''}
                        >
                          {log.entry_hash ? `${log.entry_hash.slice(0, 12)}...` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* SUB-TAB 3: SEB Generator & Exam Security Settings */}
          {activeSubTab === 'settings' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="bg-white border border-slate-300 rounded-md p-6 space-y-4">
                <h3 className="text-base font-bold text-slate-900">
                  1-Click Exam Lock File (for Safe Exam Browser)
                </h3>
                <p className="text-sm text-slate-600">
                  Download a ready-to-use lock file for both <strong>Windows and Mac</strong>{' '}
                  laptops. When students open it, their screen locks into the exam—blocking other
                  websites, apps, virtual machines, screen sharing, extra monitors, voice assistants,
                  and closing the window until the exam ends.
                </p>

                <div className="flex flex-wrap gap-2">
                  <a
                    href={`${API_BASE}/api/examiner/exams/${dashboard.exam.id}/seb-config?applyHash=1&origin=${encodeURIComponent(
                      window.location.origin
                    )}&token=${encodeURIComponent(token)}`}
                    onClick={() => {
                      setTimeout(() => void loadExamDashboard(token, dashboard.exam.id), 1000);
                    }}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-sm"
                  >
                    <Download className="w-4 h-4" />
                    Download Exam Lock File ({dashboard.exam.quiz_code}_lockdown.seb)
                  </a>
                </div>

                <hr className="border-slate-200" />

                <label className="flex items-center gap-2 text-sm font-medium text-slate-900 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={dashboard.exam.seb_required}
                    onChange={(e) =>
                      void handleSaveSettings({
                        seb_required: e.target.checked,
                        seb_config_key_hash: dashboard.exam.seb_config_key_hash || null,
                      })
                    }
                  />
                  <span>Require Safe Exam Browser (block Chrome, Safari, Edge)</span>
                </label>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Exam Lock Verification Key (Auto-filled when you download above)
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      key={dashboard.exam.seb_config_key_hash || 'empty'}
                      defaultValue={dashboard.exam.seb_config_key_hash || ''}
                      id="seb-hash-input"
                      placeholder="Optional — leave blank to simply require Safe Exam Browser"
                      className="flex-1 px-3 py-2 border border-slate-300 rounded-sm text-xs font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const el = document.getElementById('seb-hash-input') as HTMLInputElement | null;
                        void handleSaveSettings({
                          seb_required: dashboard.exam.seb_required,
                          seb_config_key_hash: el?.value || null,
                        });
                      }}
                      className="px-4 py-2 bg-slate-900 text-white text-xs font-semibold rounded-sm cursor-pointer"
                    >
                      Save Key
                    </button>
                  </div>
                </div>
              </div>

              <div className="bg-white border border-slate-300 rounded-md p-6 space-y-4 flex flex-col justify-between">
                <div className="space-y-4">
                  <h3 className="text-base font-bold text-slate-900">
                    Randomization &amp; Examination Lifecycle
                  </h3>
                  <label className="flex items-center gap-2 text-sm font-medium text-slate-900 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(dashboard.exam.shuffle_questions)}
                      onChange={(e) =>
                        void handleSaveSettings({ shuffle_questions: e.target.checked })
                      }
                    />
                    <span>
                      Shuffle both question order and multiple-choice option order per student
                    </span>
                  </label>
                  <p className="text-xs text-slate-600">
                    Each student gets questions and multiple-choice options in a different order so
                    neighbors cannot copy answers across screens, while multiple-choice grading still
                    scores accurately.
                  </p>
                </div>

                <div className="pt-4 border-t border-slate-200">
                  <div className="text-xs font-semibold text-red-800 mb-1">Remove Exam</div>
                  <p className="text-xs text-slate-600 mb-3">
                    Remove practice exams before conducting your official examination.
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleDeleteExam()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 border border-red-400 text-red-800 hover:bg-red-50 text-xs font-semibold rounded-sm cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete This Examination
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="p-10 text-center text-sm text-slate-500">
          No examination selected. Click <strong>New Exam / Upload Questions</strong> above to create
          one.
        </div>
      )}

      {/* Create New Exam Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white border border-slate-300 rounded-md max-w-3xl w-full p-6 my-8 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center border-b border-slate-200 pb-3 mb-4">
              <h2 className="text-lg font-bold text-slate-900">
                Create New Examination &amp; Upload Questions
              </h2>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="text-sm text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                Close &times;
              </button>
            </div>

            {createError && (
              <div className="mb-4 p-3 bg-red-50 border border-red-300 text-red-800 text-xs rounded-sm">
                {createError}
              </div>
            )}

            <form onSubmit={handleCreateExam} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Examination Title *
                  </label>
                  <input
                    type="text"
                    required
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="e.g., Final Examination — Neurophysiology"
                    className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Course / Class
                  </label>
                  <input
                    type="text"
                    value={newCourseCode}
                    onChange={(e) => setNewCourseCode(e.target.value)}
                    placeholder="e.g., BIO 301"
                    className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Unique Quiz Code *
                  </label>
                  <input
                    type="text"
                    required
                    value={newQuizCode}
                    onChange={(e) => setNewQuizCode(e.target.value.toUpperCase())}
                    placeholder="e.g., BIO301-FEB7"
                    className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm font-mono uppercase"
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    How Should This Exam Start?
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setNewManualStart(false)}
                      className={`px-3 py-2 text-xs font-semibold border rounded-sm text-left cursor-pointer ${
                        !newManualStart
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-slate-50 text-slate-800 border-slate-300'
                      }`}
                    >
                      Scheduled Clock Time
                    </button>
                    <button
                      type="button"
                      onClick={() => setNewManualStart(true)}
                      className={`px-3 py-2 text-xs font-semibold border rounded-sm text-left cursor-pointer ${
                        newManualStart
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-slate-50 text-slate-800 border-slate-300'
                      }`}
                    >
                      Examiner Starts Manually
                    </button>
                  </div>
                </div>
              </div>

              {newManualStart ? (
                <div className="p-3 bg-slate-50 border border-slate-300 rounded-sm flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs text-slate-700">
                    Students wait in the Waiting Room until you click <strong>Start Exam Now</strong>.
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-xs font-semibold text-slate-700">
                      Duration (minutes):
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      value={newDurationMins}
                      onChange={(e) => setNewDurationMins(Number(e.target.value) || 90)}
                      className="w-24 px-3 py-1.5 border border-slate-300 bg-white rounded-sm text-sm"
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Exam Start Time *
                    </label>
                    <input
                      type="datetime-local"
                      required
                      value={newStartLocal}
                      onChange={(e) => setNewStartLocal(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Exam End Time *
                    </label>
                    <input
                      type="datetime-local"
                      required
                      value={newEndLocal}
                      onChange={(e) => setNewEndLocal(e.target.value)}
                      className="w-full px-3 py-2 border border-slate-300 rounded-sm text-sm"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Choose Question Upload Method
                </label>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                  {(
                    [
                      ['BUILDER', '1. Type Questions Here'],
                      ['DOCX_CSV', '2. Upload Word (.docx) or Spreadsheet (.csv)'],
                      ['PDF_SPLIT', '3. Upload Exam PDF (Side-by-Side)'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setUploadMethod(key)}
                      className={`p-2.5 text-xs font-semibold border rounded-sm text-left cursor-pointer ${
                        uploadMethod === key
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-slate-50 text-slate-800 border-slate-300 hover:bg-slate-100'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {uploadMethod === 'DOCX_CSV' && (
                <div className="p-4 bg-slate-50 border border-dashed border-slate-400 rounded-sm">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 mb-1">
                    <FileUp className="w-4 h-4" />
                    <span>Import Questions from Word (.docx), CSV, or Text File</span>
                  </div>
                  <p className="text-xs text-slate-600 mb-2">
                    Numbered questions (e.g., <code>1. Explain... [20 marks]</code>) or CSV columns (
                    <code>prompt, question_type, marks, options, correct_option</code>) are parsed into
                    the preview list below so you can verify before saving.
                  </p>
                  <input
                    type="file"
                    accept=".docx,.csv,.txt"
                    onChange={(e) => void handleDocxOrCsvSelect(e)}
                    className="text-xs"
                  />
                </div>
              )}

              {uploadMethod === 'PDF_SPLIT' ? (
                <div className="p-4 bg-slate-50 border border-slate-300 rounded-sm space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-800 mb-1">
                      Upload Formatted Exam Paper (.pdf) *
                    </label>
                    <input
                      type="file"
                      accept="application/pdf"
                      onChange={(e) => void handlePdfSelect(e)}
                      className="text-xs"
                    />
                    {newPdfUrl && (
                      <div className="text-xs text-emerald-700 font-medium mt-1">
                        Uploaded: {newPdfUrl}
                      </div>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-800 mb-1">
                      Number of Answer Boxes Shown Alongside PDF
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={newPdfBoxes}
                      onChange={(e) => setNewPdfBoxes(Number(e.target.value) || 1)}
                      className="w-28 px-3 py-1.5 border border-slate-300 rounded-sm text-sm"
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex justify-between items-center">
                    <span className="text-xs font-semibold text-slate-700">
                      Questions ({draftQuestions.length})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftQuestions((prev) => [
                          ...prev,
                          {
                            prompt: '',
                            question_type: 'ESSAY',
                            options: [],
                            correct_option: null,
                            marks: 10,
                          },
                        ])
                      }
                      className="text-xs font-semibold text-slate-900 underline cursor-pointer"
                    >
                      + Add Question
                    </button>
                  </div>

                  {draftQuestions.map((q, idx) => (
                    <div key={idx} className="p-3 border border-slate-300 rounded-sm bg-slate-50 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-bold">Question {idx + 1}</span>
                        <div className="flex items-center gap-2">
                          <select
                            value={q.question_type}
                            onChange={(e) => {
                              const val = e.target.value as QuestionDraft['question_type'];
                              setDraftQuestions((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? {
                                        ...item,
                                        question_type: val,
                                        options:
                                          val === 'MCQ' && item.options.length === 0
                                            ? ['A. ', 'B. ', 'C. ', 'D. ']
                                            : item.options,
                                      }
                                    : item
                                )
                              );
                            }}
                            className="px-2 py-1 border border-slate-300 bg-white rounded-sm text-xs"
                          >
                            <option value="ESSAY">Long Essay</option>
                            <option value="SHORT_ANSWER">Short Answer</option>
                            <option value="MCQ">Multiple Choice</option>
                          </select>

                          <input
                            type="number"
                            min={1}
                            value={q.marks}
                            onChange={(e) =>
                              setDraftQuestions((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, marks: Number(e.target.value) || 1 } : item
                                )
                              )
                            }
                            className="w-20 px-2 py-1 border border-slate-300 bg-white rounded-sm text-xs"
                            title="Marks"
                          />

                          {draftQuestions.length > 1 && (
                            <button
                              type="button"
                              onClick={() =>
                                setDraftQuestions((prev) => prev.filter((_, i) => i !== idx))
                              }
                              className="text-red-700 hover:text-red-900 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </div>

                      <textarea
                        rows={2}
                        required
                        value={q.prompt}
                        onChange={(e) =>
                          setDraftQuestions((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, prompt: e.target.value } : item
                            )
                          )
                        }
                        placeholder="Enter question prompt..."
                        className="w-full p-2 border border-slate-300 bg-white rounded-sm text-xs"
                      />

                      {q.question_type === 'MCQ' && (
                        <div className="space-y-1.5">
                          <input
                            type="text"
                            value={q.options.join(' ; ')}
                            onChange={(e) =>
                              setDraftQuestions((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? {
                                        ...item,
                                        options: e.target.value.split(';').map((s) => s.trim()),
                                      }
                                    : item
                                )
                              )
                            }
                            placeholder="Options separated by semicolons (e.g., A. Option 1 ; B. Option 2)"
                            className="w-full px-2 py-1 border border-slate-300 bg-white rounded-sm text-xs"
                          />
                          <input
                            type="text"
                            value={q.correct_option || ''}
                            onChange={(e) =>
                              setDraftQuestions((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, correct_option: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Exact correct option for auto-grading (e.g., A. Option 1)"
                            className="w-full px-2 py-1 border border-slate-300 bg-white rounded-sm text-xs"
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-slate-200">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Allowed Student IDs (Optional — comma/line separated)
                  </label>
                  <textarea
                    rows={2}
                    value={newRosterText}
                    onChange={(e) => setNewRosterText(e.target.value)}
                    placeholder="Leave blank to allow any Student ID with the Quiz Code"
                    className="w-full p-2 border border-slate-300 rounded-sm text-xs font-mono"
                  />
                </div>
                <div className="space-y-2 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={newShuffle}
                      onChange={(e) => setNewShuffle(e.target.checked)}
                    />
                    <span>Shuffle question &amp; MCQ option order per student</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={newSebRequired}
                      onChange={(e) => setNewSebRequired(e.target.checked)}
                    />
                    <span>Require Safe Exam Browser (SEB) lockdown</span>
                  </label>
                  {newSebRequired && (
                    <input
                      type="text"
                      value={newSebHash}
                      onChange={(e) => setNewSebHash(e.target.value)}
                      placeholder="Optional Exam Lock Verification Key"
                      className="w-full px-2 py-1 border border-slate-300 rounded-sm font-mono text-xs"
                    />
                  )}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 border border-slate-300 text-xs font-medium rounded-sm cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="inline-flex items-center gap-1.5 px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-sm cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 rotate-180" />
                  {creating ? 'Saving Examination...' : 'Publish Examination'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
