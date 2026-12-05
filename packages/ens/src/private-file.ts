import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const windowsIO = `
$ErrorActionPreference = 'Stop'
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$writing = $env:OVERNIGHT_PRIVATE_MODE -eq 'write'
if ($writing) {
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($owner)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'Allow'))
  $stream = [IO.FileStream]::new($env:OVERNIGHT_PRIVATE_TEMP, 'CreateNew', [Security.AccessControl.FileSystemRights]::FullControl, 'None', 4096, 'None', $acl)
} else {
  $stream = [IO.FileStream]::new($env:OVERNIGHT_PRIVATE_PATH, 'Open', [Security.AccessControl.FileSystemRights]'Read,ReadPermissions', 'Read', 4096, 'None')
}
try {
  $actual = $stream.GetAccessControl()
  $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($owner.GetType()) -ne $owner -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $owner -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') {
    throw 'Invalid private ACL'
  }
  if ($writing) {
    [Console]::OpenStandardInput().CopyTo($stream)
    $stream.Flush($true)
  } else {
    $stream.CopyTo([Console]::OpenStandardOutput())
  }
} finally { $stream.Dispose() }
if ($writing) {
  Add-Type -Namespace Overnight -Name FileMove -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, ExactSpelling=true, SetLastError=true)] public static extern bool MoveFileExW(string src, string dst, uint flags);'
  if (![Overnight.FileMove]::MoveFileExW($env:OVERNIGHT_PRIVATE_TEMP, $env:OVERNIGHT_PRIVATE_PATH, 9)) {
    throw 'Private file write-through move failed'
  }
}
`;

function windowsFile(file: string, temp?: string, contents?: string): string {
  const root = process.env.SystemRoot;
  if (!root) throw new Error("Cannot locate Windows private file support");
  const ps = join(root, "System32/WindowsPowerShell/v1.0");
  const result = spawnSync(join(ps, "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsIO], {
    env: {
      SystemRoot: root, WINDIR: root, NODE_ENV: process.env.NODE_ENV, TEMP: process.env.TEMP, TMP: process.env.TMP, PSModulePath: join(ps, "Modules"),
      OVERNIGHT_PRIVATE_PATH: resolve(file), OVERNIGHT_PRIVATE_TEMP: temp && resolve(temp), OVERNIGHT_PRIVATE_MODE: temp ? "write" : "read",
    },
    input: contents, encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    maxBuffer: Infinity,
  });
  if (result.error || result.status !== 0) throw new Error("Private file access or durable publication failed; verify owner-only permissions");
  return result.stdout;
}

function requirePrivateMode(fd: number) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) throw new Error("Private file must be owned and accessible only by the current user");
}

export function readPrivateFile(file: string): string {
  if (process.platform === "win32") return windowsFile(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requirePrivateMode(fd);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

export function writePrivateFile(file: string, contents: string): void {
  const temp = file + ".tmp-" + crypto.randomUUID();
  try {
    if (process.platform === "win32") { windowsFile(file, temp, contents); return; }
    const fd = openSync(temp, "wx", 0o600);
    try {
      requirePrivateMode(fd);
      writeFileSync(fd, contents, "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
    const directory = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally { rmSync(temp, { force: true }); }
}
