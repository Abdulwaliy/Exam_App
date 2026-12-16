# Safe Exam Browser (SEB) Configuration Guide (Windows & macOS)

Safe Exam Browser (SEB) is free and open-source (`https://safeexambrowser.org`). One `.seb` configuration file works across **both Windows and macOS** laptops and across all classes/Quiz Codes.

## 1. Create `exam.seb` Using SEB Configuration Tool

1. Open **SEB Configuration Tool** (included with SEB on Windows, or Preferences inside SEB on macOS).
2. **General Tab:**
   - **Start URL:** Set to your deployed exam URL (e.g., `https://your-exam-app.onrender.com`).
   - **Administrator Password:** Set a strong password so students cannot edit the `.seb` file.
   - **Allow user to quit SEB:** Uncheck (or protect with a Quit Password known only to the examiner).
   - **Quit link (Quit URL):** Set to `https://your-exam-app.onrender.com/seb-quit` and check *Quit SEB without confirmation when opening quit link*. This allows the Examiner Dashboard to remotely unlock and close a specific student's SEB window for an approved break or after final submission.
3. **User Interface Tab:**
   - Choose **Use full screen mode** (no window close button, no address bar, no browser tabs).
   - Disable browser reload/navigation buttons as desired.
4. **HookKeys / Security Tab:**
   - Ensure `Alt+Tab` / `Cmd+Tab`, Task Manager, Force Quit, PrintScreen / macOS Screen Capture, and clipboard sharing with external apps are blocked (enabled by default in SEB exam mode).
5. **Exam Tab:**
   - Copy the generated **Configuration Key** (`ConfigKey`) or **Browser Exam Key** hash.
   - Paste the **Config Key Hash** into the exam's **SEB Config Key Hash** field in the Examiner Dashboard and toggle **Require Safe Exam Browser** ON.
6. Save the file as `exam.seb` ("Configure Client" or "Start Exam" mode).

## 2. Student Onboarding

1. Students install Safe Exam Browser once from `https://safeexambrowser.org/download_en.html` (Windows or macOS).
2. Distribute `exam.seb` ahead of exam day.
3. On exam day, students double-click `exam.seb` -> SEB locks their screen and opens the `Student ID + Quiz Code` login page.
