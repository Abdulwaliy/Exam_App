# Secure Digital Examination Platform

A locked-down, offline-resilient, real-time web examination platform designed for classroom and multi-class exams across **Windows and macOS** laptops using **Safe Exam Browser (SEB)**.

## Key Capabilities

- **Examiner Setup & 3 Question Upload Options:**
  1. **Built-In Exam Builder:** Create essays, short-answer, and multiple-choice questions directly.
  2. **Bulk Upload (`.docx` / `.csv`):** Parse existing Microsoft Word or CSV question files with a live preview step.
  3. **Split-Screen PDF Exam:** Upload an existing formatted PDF paper displayed side-by-side with numbered student answer boxes.
- **Multi-Class Concurrent Exams:** Run separate exams simultaneously using distinct **Quiz Codes** with a tabbed Examiner Live Dashboard and global urgent alerts.
- **Server-Authoritative Timing:** Fixed global `start_time_utc` and `end_time_utc` enforced by the server clock (early logins wait in a locked Waiting Room with questions hidden until start time).
- **No-Close Window & Multi-Layer Anti-Cheating Security (Week 2):**
  - **1-Click `.seb` Lockdown File Generator:** Generates a cross-platform `exam.seb` file (Windows & macOS) with fullscreen kiosk mode, anti-VM (`allowVirtualMachine = false`), anti-screen-share, single-monitor enforcement, private clipboard, disabled Siri/Dictation/Spellcheck, and cryptographic `ConfigKeyHash` verification across HTTP & WebSockets.
  - **Live 4-Digit Whiteboard Classroom PIN:** Optional physical room PIN + client IP & headcount visibility to stop remote out-of-room logins.
  - **Strict No Copy/Cut/Paste/Drop for Students:** Disables copy, cut, paste, drag-and-drop, right-click, and Print/DevTools shortcuts, plus server-side **typing-burst anomaly detection** and per-student question + MCQ option shuffling.
  - **AES-GCM Encrypted Offline Storage & SHA-256 Hash-Chained Audit Log:** Encrypts IndexedDB drafts via Web Crypto `AES-GCM` with SHA-256 payload signatures, strict post-deadline offline grace validation, and a cryptographically verifiable SHA-256 hash-chained audit trail.
- **Examiner-Controlled Breaks:** Students cannot exit on their own. When approving a break (e.g., bathroom), the examiner chooses **Pause Timer** or **Keep Timer Running** for that individual student, locking the screen or triggering SEB's Quit URL.
- **Offline-First Auto-Save, Paper Fallback & Return-to-PC Decision:** Every edit saves immediately to local **IndexedDB (Dexie.js)** before syncing over **Socket.IO**. If Wi-Fi drops, already-written answers remain intact and students can either continue offline or freeze their digital attempt and **Switch to Paper** with a verification code—and if connectivity/PC issues recover, the examiner can decide to switch any paper student **back onto the PC** (with optional outage-time compensation while retaining their partial paper code).
- **Live Monitoring, Re-Entry Approval & Grading Export:** View live answers per student as they type, approve crash/battery re-entries, record tamper-evident audit logs, grade inline, and export printable scripts or a Gradebook CSV.

---

## Project Structure

- `backend/` — Node.js (v22.5+/v24), TypeScript, Express, Socket.IO, built-in `node:sqlite` (WAL mode), `mammoth` (`.docx` parser).
- `frontend/` — React, TypeScript, Vite, Tailwind CSS, Socket.IO Client, Dexie.js (IndexedDB).
- `seb/` — Safe Exam Browser setup guide for Windows & macOS.

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js v22.5+ or v24+** (uses built-in `node:sqlite` with zero C++ build dependencies).

### 1. Install Dependencies
```bash
npm run install:all
```

### 2. Run Backend & Frontend (Development)
In terminal 1:
```bash
npm run dev:backend
```
*(Runs on `http://localhost:4000` and seeds synthetic sample exams automatically.)*

In terminal 2:
```bash
npm run dev:frontend
```
*(Runs on `http://localhost:5173` and proxies `/api`, `/uploads`, and `/socket.io` to `localhost:4000`.)*

### Default Demo Credentials
- **Examiner Passcode:** `examiner2027` (override via `EXAMINER_PASSCODE` env variable)
- **Pre-Seeded Synthetic Quiz Codes:**
  - `NEURO-101` *(Active immediately for live testing)*
  - `CS-204` *(Second concurrent class exam)*

---

## Production Build (Single-Service Deployment for Render)

Building both workspaces configures the backend to serve the compiled React frontend (`frontend/dist`) directly on one port:

```bash
npm run build
npm start
```
