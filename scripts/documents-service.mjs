// Starts the Windows-only Documents service (docs-service/) together with local mode, so the
// Documents page works whenever the website runs. Best effort by design: it never blocks or fails
// the website. The service is launched detached and hidden on Windows (also from WSL through
// interop); a second start exits by itself because the port is already taken.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const WINDOWS_POWERSHELL =
  '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

export function documentsServicePaths(projectDir) {
  const dir = resolve(projectDir, 'docs-service');
  return { dir, pythonw: resolve(dir, '.venv', 'Scripts', 'pythonw.exe') };
}

export function isWsl(env = process.env, read = readFileSync) {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(read('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

function wslToWindowsPath(path) {
  return execFileSync('wslpath', ['-w', path], { encoding: 'utf8' }).trim();
}

/** PowerShell command that starts the service hidden and detached from this process tree. */
export function documentsStartCommand(windowsPythonw, windowsDir) {
  const quote = (value) => `'${value.replace(/'/g, "''")}'`;
  return `Start-Process -WindowStyle Hidden -FilePath ${quote(windowsPythonw)} -ArgumentList '-I','app\\server.py' -WorkingDirectory ${quote(windowsDir)}`;
}

export function startDocumentsService({
  projectDir,
  log = console.log,
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  run = spawn,
  toWindowsPath = wslToWindowsPath,
} = {}) {
  if (env.MYPLAN_DOCUMENTS === '0') return 'disabled';
  const windows = platform === 'win32';
  if (!windows && (platform !== 'linux' || !isWsl(env))) return 'unsupported';
  const { dir, pythonw } = documentsServicePaths(projectDir);
  if (!exists(pythonw)) {
    log(
      'Documents service is not set up (run docs-service\\setup.cmd on Windows); Documents stays offline.',
    );
    return 'not-installed';
  }
  try {
    const command = documentsStartCommand(
      windows ? pythonw : toWindowsPath(pythonw),
      windows ? dir : toWindowsPath(dir),
    );
    const powershell =
      !windows && exists(WINDOWS_POWERSHELL)
        ? WINDOWS_POWERSHELL
        : 'powershell.exe';
    const child = run(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.once?.('error', (error) =>
      log(`Documents service could not be started: ${error.message}`),
    );
    child.unref?.();
    log('Documents service start requested (http://127.0.0.1:8765).');
    return 'started';
  } catch (error) {
    log(
      `Documents service could not be started: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'error';
  }
}
