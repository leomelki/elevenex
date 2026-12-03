import { BadRequestException } from '@nestjs/common';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface AgentLaunch {
  requestId: string;
  title?: string;
  cwd?: string;
  command?: string;
  argv?: string[];
  mode?: 'shell';
}

export function terminalProgram(spec: AgentLaunch) {
  if (
    [spec.command, spec.argv, spec.mode].filter((value) => value !== undefined)
      .length !== 1
  )
    throw new BadRequestException(
      'Supply exactly one of command, argv or mode:"shell".',
    );
  const windows = process.platform === 'win32';
  const shell = windows
    ? join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
    : '/bin/sh';
  if (spec.argv)
    return {
      file: spec.argv[0],
      args: spec.argv.slice(1),
      display: JSON.stringify(spec.argv),
      shell: false,
    };
  if (spec.mode === 'shell')
    return {
      file: shell,
      args: windows ? ['-NoLogo', '-NoProfile'] : ['-i'],
      display: shell,
      shell: true,
    };
  const command = spec.command;
  if (!command) throw new BadRequestException('A shell command is required.');
  return {
    file: shell,
    args: windows
      ? ['-NoLogo', '-NoProfile', '-Command', command]
      : ['-c', command],
    display: command,
    shell: false,
  };
}

export async function terminalDirectory(root: string, directory = '.') {
  if (isAbsolute(directory) || /^[a-zA-Z]:/.test(directory))
    throw new BadRequestException('cwd must be task-relative.');
  const [base, target] = await Promise.all([
    realpath(root),
    realpath(resolve(root, directory)),
  ]);
  const rel = relative(base, target);
  if (
    rel === '..' ||
    rel.startsWith('..' + sep) ||
    isAbsolute(rel) ||
    !(await stat(target)).isDirectory()
  )
    throw new BadRequestException(
      'Choose a directory inside the active task checkout.',
    );
  return target;
}
