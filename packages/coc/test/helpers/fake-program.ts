/**
 * Stand-ins for the programs that CoC starts, such as an agent's CLI: a Node
 * script behind a program file of its own. On Windows only an `.exe` starts
 * without a shell, so there the file is a small launcher, built once with the
 * C# compiler that comes with Windows.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Starts Node with the script named beside it, on its own input, output and
 * raw arguments, and answers its exit code. The job makes Node end with the
 * launcher, however that ends; what Node starts is not in it, as elsewhere.
 */
const LAUNCHER = `
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

static class Launcher {
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong Reads, Writes, Others, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static int Main() {
        string[] run = File.ReadAllLines(System.Reflection.Assembly.GetExecutingAssembly().Location + ".txt");
        string line = Environment.CommandLine;
        int end = line.StartsWith("\\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        string rest = end <= 0 ? "" : line.Substring(end);

        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Limits limits = new Limits();
        limits.Flags = 0x2000 | 0x1000; // KILL_ON_JOB_CLOSE, SILENT_BREAKAWAY_OK
        if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))) throw new System.ComponentModel.Win32Exception();

        ProcessStartInfo start = new ProcessStartInfo(run[0], "\\"" + run[1] + "\\" " + rest);
        start.UseShellExecute = false;
        using (Process node = Process.Start(start)) {
            if (!AssignProcessToJobObject(job, node.Handle) && !node.HasExited) throw new System.ComponentModel.Win32Exception();
            node.WaitForExit();
            return node.ExitCode;
        }
    }
}
`;

let launcher: Buffer | undefined;

function buildLauncher(): Buffer {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-fake-program-'));
    try {
        const [source, exe] = [path.join(dir, 'launcher.cs'), path.join(dir, 'launcher.exe')];
        fs.writeFileSync(source, LAUNCHER);
        const compiler = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
        execFileSync(compiler, ['/nologo', '/platform:x64', `/out:${exe}`, source], { stdio: 'pipe' });
        return fs.readFileSync(exe);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}

/** Make `program` run the Node script `script`; answers its file, which ends in `.exe` on Windows. */
export function writeFakeProgram(program: string, script: string): string {
    fs.mkdirSync(path.dirname(program), { recursive: true });
    if (process.platform !== 'win32') {
        fs.writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
        return program;
    }
    const exe = `${program}.exe`;
    fs.writeFileSync(exe, launcher ??= buildLauncher());
    fs.writeFileSync(`${exe}.txt`, `${process.execPath}\n${script}\n`);
    return exe;
}
