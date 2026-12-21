import React, { useState } from 'react';
import { ExaminerPortal } from './components/ExaminerPortal';
import { StudentPortal } from './components/StudentPortal';

function isExaminerRoute(): boolean {
  return window.location.pathname.startsWith('/examiner') || window.location.hash === '#examiner';
}

export const App: React.FC = () => {
  const [role, setRole] = useState<'student' | 'examiner'>(() =>
    isExaminerRoute() ? 'examiner' : 'student'
  );

  const switchToStudent = () => {
    window.history.pushState({}, '', '/');
    setRole('student');
  };

  return role === 'examiner' ? (
    <ExaminerPortal onSwitchToStudent={switchToStudent} />
  ) : (
    <StudentPortal />
  );
};

export default App;
