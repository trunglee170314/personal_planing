import { describe, expect, it, vi } from 'vitest';
import {
  documentsStartCommand,
  isWsl,
  startDocumentsService,
} from '../scripts/documents-service.mjs';

function fakeRun() {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    return { once: vi.fn(), unref: vi.fn() };
  };
  return { calls, run };
}

describe('Documents service launcher', () => {
  it('starts the service hidden through PowerShell from WSL', () => {
    const { calls, run } = fakeRun();
    const logs = [];
    const result = startDocumentsService({
      projectDir: '/mnt/c/repo',
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
      exists: () => true,
      run,
      toWindowsPath: (path) =>
        path.replace('/mnt/c', 'C:').replaceAll('/', '\\'),
      log: (line) => logs.push(line),
    });
    expect(result).toBe('started');
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toMatch(/powershell\.exe$/);
    expect(calls[0].args.at(-1)).toBe(
      "Start-Process -WindowStyle Hidden -FilePath 'C:\\repo\\docs-service\\.venv\\Scripts\\pythonw.exe' -ArgumentList '-I','app\\server.py' -WorkingDirectory 'C:\\repo\\docs-service'",
    );
    expect(calls[0].options.stdio).toBe('ignore');
    expect(logs.at(-1)).toMatch(/start requested/);
  });

  it('does nothing when the service is not installed, disabled, or off Windows/WSL', () => {
    const { calls, run } = fakeRun();
    const base = { projectDir: '/repo', run, log: () => {} };
    expect(
      startDocumentsService({
        ...base,
        platform: 'win32',
        env: {},
        exists: () => false,
      }),
    ).toBe('not-installed');
    expect(
      startDocumentsService({
        ...base,
        platform: 'win32',
        env: { MYPLAN_DOCUMENTS: '0' },
        exists: () => true,
      }),
    ).toBe('disabled');
    expect(
      startDocumentsService({
        ...base,
        platform: 'darwin',
        env: {},
        exists: () => true,
      }),
    ).toBe('unsupported');
    expect(calls).toHaveLength(0);
  });

  it('never throws into the website launcher', () => {
    const result = startDocumentsService({
      projectDir: '/repo',
      platform: 'win32',
      env: {},
      exists: () => true,
      run: () => {
        throw new Error('spawn failed');
      },
      log: () => {},
    });
    expect(result).toBe('error');
  });

  it('quotes paths for PowerShell', () => {
    expect(
      documentsStartCommand("C:\\O'Brien\\pythonw.exe", 'C:\\x'),
    ).toContain("'C:\\O''Brien\\pythonw.exe'");
  });

  it('detects WSL from the environment or the kernel version', () => {
    expect(isWsl({ WSL_INTEROP: '/run/WSL/1_interop' })).toBe(true);
    expect(
      isWsl({}, () => 'Linux version 6.6.87.2-microsoft-standard-WSL2'),
    ).toBe(true);
    expect(isWsl({}, () => 'Linux version 6.8.0-generic')).toBe(false);
  });
});
