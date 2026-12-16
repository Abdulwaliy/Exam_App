import React, { useState } from 'react';
import { ExaminerPortal } from './components/ExaminerPortal';
import { StudentPortal } from './components/StudentPortal';

export const App: React.FC = () => {
  const [role, setRole] = useState<'student' | 'examiner'>(() =>
    window.location.hash === '#examiner' ? 'examiner' : 'student'
  );

  const switchToExaminer = () => {
    window.location.hash = 'examiner';
    setRole('examiner');
  };

  const switchToStudent = () => {
    window.location.hash = '';
    setRole('student');
  };

  return role === 'examiner' ? (
    <ExaminerPortal onSwitchToStudent={switchToStudent} />
  ) : (
    <StudentPortal onSwitchToExaminer={switchToExaminer} />
  );
};

export default App;
