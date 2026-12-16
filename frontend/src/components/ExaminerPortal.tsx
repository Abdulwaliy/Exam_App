import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  AlertCircle,
  CheckCircle,
  Download,
  FileSpreadsheet,
  FileUp,
  PauseCircle,
  PlayCircle,
  Plus,
  Printer,
  RefreshCw,
  Shield,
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
  const [activeSubTab, setActiveSubTab] = useState<'students' | 'audit' | 'settings'>('students');
  const [allowBreakWindowClose, setAllowBreakWindowClose] = useState(false);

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
  const [newRosterText, setNewRosterText] = useState('');
  const [newShuffle, setNewShuffle] = useState(false);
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
  const [gradeInputs, setGradeInputs] = useState<Record<string, { marks: string; feedback: string }>>({});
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
      setSelectedExamId((prev) => prev || data.exams[0]?.id || null);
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
    if (!token || !selectedExamId) return;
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

    sock.on(
      'dashboard:audit_added',
      (payload: {
        exam_id: string;
        student_id: string;
        event_type: string;
        details: string;
        created_at_utc: string;
      }) => {
        if (payload.exam_id !== selectedExamId) return;
        setDashboard((prev) => {
          if (!prev) return prev;
          const nextLog: AuditLogRecord = {
            id: Date.now(),
            exam_id: payload.exam_id,
            attempt_id: null,
            student_id: payload.student_id,
            event_type: payload.event_type,
            details: payload.details,
            created_at_utc: payload.created_at_utc,
          };
          return { ...prev, auditLogs: [nextLog, ...prev.auditLogs] };
        });
      }
    );

    sock.on('examiners:summary_tick', () => {
      void loadExamsList(token);
    });

    return () => {
      sock.disconnect();
      socketRef.current = null;
    };
  }, [token, selectedExamId, loadExamsList, updateOffset]);

  // Switch Socket room when switching class tabs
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

  // Sync grade inputs when switching selected student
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

  // File Parsing (.docx / .csv) & PDF Upload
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
          start_time_utc: new Date(newStartLocal).toISOString(),
          end_time_utc: new Date(newEndLocal).toISOString(),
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

  const handleToggleSeb = async (sebReq: boolean, sebHash: string | null) => {
    if (!token || !dashboard) return;
    await apiFetch(`/api/examiner/exams/${dashboard.exam.id}/settings`, {
      method: 'PATCH',
      headers: { 'x-examiner-token': token },
      body: JSON.stringify({
        seb_required: sebReq,
        seb_config_key_hash: sebHash,
      }),
    });
    await loadExamDashboard(token, dashboard.exam.id);
  };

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
            Sign in to upload exams, monitor live student scripts across concurrent classes, approve
            breaks, and export graded responses.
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
          Authoritative Server Clock &bull; Multi-Class Concurrent Exam Control
        </div>
      </div>
    );
  }

  // Global cross-class alerts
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
              Server UTC: {new Date(authoritativeNowMs).toISOString().slice(0, 19).replace('T', ' ')}Z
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
          {/* Exam Overview Bar */}
          <div className="bg-white border border-slate-300 rounded-md p-4 flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 bg-slate-900 text-white text-xs font-mono font-bold rounded-sm">
                  Quiz Code: {dashboard.exam.quiz_code}
                </span>
                <span className="text-xs text-slate-500 font-mono">
                  {dashboard.exam.course_code} &bull; {dashboard.questions.length} Questions &bull;{' '}
                  {dashboard.exam.question_mode === 'PDF_SPLIT' ? 'Split-Screen PDF' : 'Structured'}
                </span>
                {dashboard.exam.seb_required && (
                  <span className="px-2 py-0.5 bg-emerald-100 border border-emerald-400 text-emerald-900 text-xs font-medium rounded-sm">
                    SEB Lockdown Active
                  </span>
                )}
              </div>
              <h2 className="text-lg font-bold text-slate-900 mt-1">{dashboard.exam.title}</h2>
              <div className="text-xs text-slate-600">
                Scheduled Window: {new Date(dashboard.exam.start_time_utc).toLocaleString()} &rarr;{' '}
                {new Date(dashboard.exam.end_time_utc).toLocaleString()}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void loadExamDashboard(token, dashboard.exam.id)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 hover:bg-slate-100 text-xs font-medium rounded-sm cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Refresh
              </button>
              <a
                href={`${API_BASE}/api/examiner/exams/${dashboard.exam.id}/export-scripts?token=${token}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 hover:bg-slate-100 text-xs font-medium rounded-sm"
              >
                <Printer className="w-3.5 h-3.5" />
                Print / Save All Scripts (PDF)
              </a>
              <a
                href={`${API_BASE}/api/examiner/exams/${dashboard.exam.id}/export-csv?token=${token}`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium rounded-sm"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                Export Gradebook (.csv)
              </a>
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
              onClick={() => setActiveSubTab('audit')}
              className={`px-4 py-2 text-xs font-semibold border-b-2 cursor-pointer ${
                activeSubTab === 'audit'
                  ? 'border-slate-900 text-slate-900'
                  : 'border-transparent text-slate-600'
              }`}
            >
              Tamper-Evident Audit Log ({dashboard.auditLogs.length})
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
              SEB &amp; Exam Settings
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
                    <strong className="font-mono">{dashboard.exam.quiz_code}</strong> with the class.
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
                              ? 'PAPER → PC REQ'
                              : a.status}
                          </span>
                        </div>

                        <div
                          className={`flex items-center justify-between text-xs ${
                            isSelected ? 'text-slate-300' : 'text-slate-600'
                          }`}
                        >
                          <span>
                            Answered: {studentAnswers.length}/{dashboard.questions.length}
                          </span>
                          <span className="font-mono">
                            {a.status === 'SUBMITTED'
                              ? 'Done'
                              : `Time left: ${formatCountdown(liveRemaining)}`}
                            {a.total_paused_seconds > 0 ? ` (Paused ${a.total_paused_seconds}s)` : ''}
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
                    {/* Student Header & Live Controls */}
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
                            &bull; Status: <strong>{selectedAttempt.status}</strong>
                            {selectedAttempt.paper_verification_code
                              ? ` • Paper Code: ${selectedAttempt.paper_verification_code}`
                              : ''}
                          </div>
                        </div>

                        {gradeSavedMsg && (
                          <span className="text-xs text-emerald-700 font-semibold flex items-center gap-1">
                            <CheckCircle className="w-3.5 h-3.5" /> {gradeSavedMsg}
                          </span>
                        )}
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
                                Revision #{ans.revision} &bull; Last synced:{' '}
                                {new Date(ans.server_updated_at).toLocaleTimeString()}
                              </div>
                            )}

                            {/* Inline Grading Row */}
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

          {/* SUB-TAB 2: Audit Log */}
          {activeSubTab === 'audit' && (
            <div className="bg-white border border-slate-300 rounded-md overflow-hidden">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-100 border-b border-slate-300 text-slate-800">
                    <th className="p-3 font-semibold">Server Time (UTC)</th>
                    <th className="p-3 font-semibold">Student ID</th>
                    <th className="p-3 font-semibold">Event Type</th>
                    <th className="p-3 font-semibold">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {dashboard.auditLogs.map((log) => (
                    <tr key={log.id} className="border-b border-slate-200 hover:bg-slate-50">
                      <td className="p-2.5 font-mono text-slate-600">{log.created_at_utc}</td>
                      <td className="p-2.5 font-mono font-semibold">{log.student_id || 'SYSTEM'}</td>
                      <td className="p-2.5 font-mono font-semibold text-slate-900">
                        {log.event_type}
                      </td>
                      <td className="p-2.5 text-slate-700">{log.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* SUB-TAB 3: SEB Lockdown Settings */}
          {activeSubTab === 'settings' && (
            <div className="bg-white border border-slate-300 rounded-md p-6 max-w-2xl space-y-4">
              <h3 className="text-base font-bold text-slate-900">
                Safe Exam Browser (SEB) Anti-Bypass Enforcement
              </h3>
              <p className="text-sm text-slate-600">
                When enabled, students cannot open this exam in Chrome, Safari, or Edge. The server
                verifies the cryptographic <code>X-SafeExamBrowser-ConfigKeyHash</code> header sent by
                Safe Exam Browser on Windows and macOS.
              </p>

              <label className="flex items-center gap-2 text-sm font-medium text-slate-900 cursor-pointer">
                <input
                  type="checkbox"
                  checked={dashboard.exam.seb_required}
                  onChange={(e) =>
                    void handleToggleSeb(
                      e.target.checked,
                      dashboard.exam.seb_config_key_hash || null
                    )
                  }
                />
                <span>Require Safe Exam Browser (block standard web browsers)</span>
              </label>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Expected SEB ConfigKeyHash (Optional — leave blank to verify SEB client header/agent)
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    defaultValue={dashboard.exam.seb_config_key_hash || ''}
                    id="seb-hash-input"
                    placeholder="64-character SHA-256 ConfigKeyHash from SEB Config Tool"
                    className="flex-1 px-3 py-2 border border-slate-300 rounded-sm text-xs font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const el = document.getElementById('seb-hash-input') as HTMLInputElement | null;
                      void handleToggleSeb(dashboard.exam.seb_required, el?.value || null);
                    }}
                    className="px-4 py-2 bg-slate-900 text-white text-xs font-semibold rounded-sm cursor-pointer"
                  >
                    Save Hash
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="p-10 text-center text-sm text-slate-500">Loading examination data...</div>
      )}

      {/* Create New Exam Modal (Supports All 3 Question Upload Options) */}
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
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Fixed Global Start Time *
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
                    Fixed Global End Time *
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

              {/* 3 Question Upload Mode Switcher */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                  Choose Question Upload Method
                </label>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                  {(
                    [
                      ['BUILDER', '1. Built-In Exam Builder'],
                      ['DOCX_CSV', '2. Bulk Upload Word (.docx) / CSV'],
                      ['PDF_SPLIT', '3. Split-Screen Exam PDF'],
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

              {/* Upload Option 2: Word / CSV File Picker */}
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

              {/* Upload Option 3: Split-Screen PDF Picker */}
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
                /* Editable Question List (Shared by Builder & Word/CSV Import Preview) */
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

              {/* Optional Security & Roster Controls */}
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
                    <span>Shuffle question order per student (anti-glancing)</span>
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
                      placeholder="Optional SEB ConfigKeyHash"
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
