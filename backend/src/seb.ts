import crypto from 'node:crypto';

export interface SebConfigOptions {
  startUrl: string;
  quitUrl: string;
  examTitle: string;
  quitPassword?: string;
}

/**
 * Builds a cross-platform Safe Exam Browser (.seb) XML Property List configuration
 * compatible with both Windows and macOS SEB clients.
 *
 * Enforces:
 * - Fullscreen kiosk window (no close button, no address bar, no reload/back)
 * - No Virtual Machines (allowVirtualMachine = false)
 * - No Screen Sharing / Capture (allowScreenSharing = false, enableScreenCapture = false)
 * - Single display only (allowedDisplaysMaxNumber = 1)
 * - Isolated private clipboard (enablePrivateClipboard = true)
 * - No OS voice/AI/lookup/spellcheck assistants (Siri, Dictation, SpellCheck disabled)
 * - Controlled exit strictly via Examiner Quit URL (/seb-quit)
 */
export function generateSebConfigXml(opts: SebConfigOptions): {
  xml: string;
  configKeyHash: string;
} {
  const hashedQuitPassword = crypto
    .createHash('sha256')
    .update(opts.quitPassword || 'examiner2027', 'utf8')
    .digest('hex');

  const settings: Record<string, boolean | number | string> = {
    allowDeveloperTools: false,
    allowDictation: false,
    allowDisplayMirroring: false,
    allowLookup: false,
    allowPreferencesWindow: false,
    // Allow quitting ONLY via secret Examiner Quit Password (Ctrl+Q / Cmd+Q) or /seb-quit Quit URL.
    // Students cannot close SEB without the password, while the examiner can always unlock a stuck PC.
    allowQuit: true,
    allowScreenSharing: false,
    allowSiri: false,
    allowSpellCheck: false,
    allowSwitchToApplications: false,
    allowUserSwitching: false,
    allowVirtualMachine: false,
    allowedDisplaysMaxNumber: 1,
    browserMessagingSocket: '',
    browserViewMode: 1, // 1 = Fullscreen kiosk mode
    enableAltEsc: false,
    enableAltF4: false,
    enableAltMouseWheel: false,
    enableAltTab: false,
    enableBrowserWindowToolbar: false,
    enableCtrlEsc: false,
    enableEsc: false,
    enableF1: false,
    enableF2: false,
    enableF3: false,
    enableF4: false,
    enableF5: false,
    enableF6: false,
    enableF7: false,
    enableF8: false,
    enableF9: false,
    enableF10: false,
    enableF11: false,
    enableF12: false,
    enableJavaScript: true,
    enablePlugIns: false,
    enablePrintScreen: false,
    enablePrivateClipboard: true,
    enableRightMouse: false,
    enableScreenCapture: false,
    enableStartMenu: false,
    enableTouchExit: false,
    enableURLFilter: false,
    enableZoomPage: true,
    enableZoomText: true,
    hashedQuitPassword,
    ignoreQuitPassword: false,
    mainBrowserWindowHeight: '100%',
    mainBrowserWindowWidth: '100%',
    newBrowserWindowByLinkBlockForeign: true,
    newBrowserWindowByLinkPolicy: 0, // Block opening new tabs/windows
    newBrowserWindowByScriptPolicy: 0,
    originatorVersion: 'SEB_Win_3.8.0',
    quitURL: opts.quitUrl,
    quitURLConfirm: false,
    sendBrowserExamKey: true,
    showMenuBar: false,
    showNavigationButtons: false,
    showReloadButton: false,
    showSideMenu: false,
    showTaskBar: false,
    showTime: true,
    startURL: opts.startUrl,
    taskBarHeight: 40,
  };

  // Canonical SEB-JSON ConfigKey computation (sorted keys alphabetically, compact JSON, SHA-256)
  const sortedKeys = Object.keys(settings).sort((a, b) => a.localeCompare(b, 'en'));
  const canonicalJsonPairs = sortedKeys.map(
    (k) => `${JSON.stringify(k)}:${JSON.stringify(settings[k])}`
  );
  const canonicalJson = `{${canonicalJsonPairs.join(',')}}`;
  const configKeyHash = crypto.createHash('sha256').update(canonicalJson, 'utf8').digest('hex');

  const escapeXml = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');

  const plistEntries = sortedKeys
    .map((key) => {
      const val = settings[key];
      let renderedVal: string;
      if (typeof val === 'boolean') {
        renderedVal = val ? '<true/>' : '<false/>';
      } else if (typeof val === 'number') {
        renderedVal = `<integer>${val}</integer>`;
      } else {
        renderedVal = `<string>${escapeXml(val)}</string>`;
      }
      return `    <key>${escapeXml(key)}</key>\n    ${renderedVal}`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
${plistEntries}
  </dict>
</plist>
`;

  return { xml, configKeyHash };
}
