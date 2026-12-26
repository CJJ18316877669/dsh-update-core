import { execFile } from 'node:child_process';

const ACTIVATION_TIMEOUT_MS = 20_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * PowerShell that restores and focuses the Desktop's main window, then proves
 * which window is actually foreground. A `SetForegroundWindow` return value of
 * true is not proof of activation, so every strategy is checked against
 * `GetForegroundWindow()`.
 *
 * @param {string} exe Absolute path of the Desktop executable.
 * @returns {string}
 */
export function buildActivationScript(exe) {
  const escaped = String(exe).replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$target = [IO.Path]::GetFullPath('${escaped}')
$owner = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Where-Object { try { [IO.Path]::GetFullPath($_.Path) -ieq $target } catch { $false } } | Sort-Object StartTime -Descending | Select-Object -First 1
if ($null -eq $owner) {
  [pscustomobject]@{ ok = $false; reason = 'no-window' } | ConvertTo-Json -Compress
  exit 4
}
$h = $owner.MainWindowHandle
$sig = '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId); [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach); [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId(); [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);'
try { Add-Type -MemberDefinition $sig -Name DshFg -Namespace Dsh -ErrorAction Stop | Out-Null } catch {
  [pscustomobject]@{ ok = $false; reason = 'add-type-failed'; detail = $_.Exception.Message; handle = ('0x{0:X}' -f [int64]$h) } | ConvertTo-Json -Compress
  exit 5
}
$result = [ordered]@{ ok = $false; reason = 'not-foreground'; pid = [int]$owner.Id; handle = ('0x{0:X}' -f [int64]$h); title = [string]$owner.MainWindowTitle; foreground = ''; steps = @() }
$result.steps += ('show:' + [Dsh.DshFg]::ShowWindowAsync($h, 9))
Start-Sleep -Milliseconds 300
if ([Dsh.DshFg]::GetForegroundWindow() -eq $h) { $result.ok = $true; $result.reason = 'restored-foreground' }
if (-not $result.ok) {
  $set = [Dsh.DshFg]::SetForegroundWindow($h)
  $result.steps += ('set:' + $set)
  Start-Sleep -Milliseconds 250
  if ([Dsh.DshFg]::GetForegroundWindow() -eq $h) { $result.ok = $true; $result.reason = 'set-foreground' }
}
if (-not $result.ok) {
  $fg = [Dsh.DshFg]::GetForegroundWindow()
  $fgPid = [uint32]0
  $fgThread = [Dsh.DshFg]::GetWindowThreadProcessId($fg, [ref]$fgPid)
  $targetPid = [uint32]0
  $targetThread = [Dsh.DshFg]::GetWindowThreadProcessId($h, [ref]$targetPid)
  $cur = [Dsh.DshFg]::GetCurrentThreadId()
  $a1 = [Dsh.DshFg]::AttachThreadInput($cur, $fgThread, $true)
  $a2 = [Dsh.DshFg]::AttachThreadInput($cur, $targetThread, $true)
  try {
    $b = [Dsh.DshFg]::BringWindowToTop($h)
    $t1 = [Dsh.DshFg]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x43)
    $t2 = [Dsh.DshFg]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x43)
    $set2 = [Dsh.DshFg]::SetForegroundWindow($h)
    $result.steps += ('attach:' + $a1 + ',' + $a2 + ' bring:' + $b + ' top:' + $t1 + ',' + $t2 + ' set2:' + $set2)
  } finally {
    if ($a2) { [void][Dsh.DshFg]::AttachThreadInput($cur, $targetThread, $false) }
    if ($a1) { [void][Dsh.DshFg]::AttachThreadInput($cur, $fgThread, $false) }
  }
  Start-Sleep -Milliseconds 250
  if ([Dsh.DshFg]::GetForegroundWindow() -eq $h) { $result.ok = $true; $result.reason = 'attach-topmost' }
}
if (-not $result.ok) {
  try {
    [Dsh.DshFg]::SwitchToThisWindow($h, $true)
    $result.steps += 'switch-to-this-window'
  } catch { $result.steps += 'switch-failed' }
  Start-Sleep -Milliseconds 250
  if ([Dsh.DshFg]::GetForegroundWindow() -eq $h) { $result.ok = $true; $result.reason = 'switch-to-this-window' }
}
if (-not $result.ok) {
  [void][Dsh.DshFg]::ShowWindowAsync($h, 9)
  $set3 = [Dsh.DshFg]::SetForegroundWindow($h)
  $result.steps += ('final-set:' + $set3)
  Start-Sleep -Milliseconds 200
  if ([Dsh.DshFg]::GetForegroundWindow() -eq $h) { $result.ok = $true; $result.reason = 'final-set' }
}
$result.foreground = ('0x{0:X}' -f [int64][Dsh.DshFg]::GetForegroundWindow())
$result.steps = ($result.steps -join ' ')
$result | ConvertTo-Json -Compress -Depth 4
if (-not $result.ok) { exit 6 }
`;
}

/**
 * Run one PowerShell activation attempt and parse its JSON result.
 * @param {string} script
 * @param {number} timeoutMs
 * @returns {Promise<object>}
 */
function runPowerShell(script, timeoutMs) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const code = typeof error?.code === 'number' ? error.code : (error ? -1 : 0);
      const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
      let parsed = null;
      if (lines.length > 0) {
        try { parsed = JSON.parse(lines[lines.length - 1]); } catch { parsed = null; }
      }
      if (parsed && typeof parsed === 'object') {
        resolve({ ...parsed, ok: parsed.ok === true, code });
        return;
      }
      const detail = String(stderr || error?.message || '').trim();
      resolve({ ok: false, reason: detail || `exit-${code}`, code });
    });
  });
}

/**
 * Restore and focus the relaunched Desktop window.
 *
 * A process started by a background helper has no foreground rights; Windows
 * may leave its window behind the current application. Each attempt repairs
 * the z-order and checks that the window really became foreground before
 * reporting success, so callers can retry instead of trusting a boolean API
 * result.
 *
 * @param {string} exe Absolute path of the Desktop executable.
 * @param {{ attempts?: number, delayMs?: number, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, reason?: string, attempts?: number, handle?: string, foreground?: string, steps?: string, code?: number }>}
 */
export async function activateDesktopWindow(exe, options = {}) {
  const attempts = Number.isInteger(options.attempts) && options.attempts > 0 ? options.attempts : 3;
  const delayMs = Number.isFinite(options.delayMs) && options.delayMs >= 0 ? Number(options.delayMs) : 800;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Number(options.timeoutMs)
    : ACTIVATION_TIMEOUT_MS;
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported-platform', attempts: 0 };
  if (typeof exe !== 'string' || exe.trim() === '') return { ok: false, reason: 'missing-exe', attempts: 0 };

  const script = buildActivationScript(exe);
  let last = { ok: false, reason: 'not-attempted', attempts: 0 };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const outcome = await runPowerShell(script, timeoutMs);
    last = { ...outcome, attempts: attempt };
    if (outcome.ok === true) return last;
    if (attempt < attempts) await sleep(delayMs);
  }
  return last;
}
