import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPrivateFile, writePrivateFile } from "../src/private-file.js";

function fixturePermissions(file: string, widen = false) {
  if (process.platform !== "win32") {
    if (widen) chmodSync(file, 0o644);
    return (statSync(file).mode & 0o777) === 0o600;
  }
  const script = `
    $ErrorActionPreference = 'Stop'
    $p = $env:OVERNIGHT_TEST_FILE
    $acl = [IO.File]::GetAccessControl($p)
    if ($env:OVERNIGHT_TEST_WIDEN -eq 'yes') {
      $world = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($world, 'Read', 'Allow'))
      [IO.File]::SetAccessControl($p, $acl)
      $acl = [IO.File]::GetAccessControl($p)
    }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $private = $acl.AreAccessRulesProtected -and $acl.GetOwner($sid.GetType()) -eq $sid -and $rules.Count -eq 1 -and $rules[0].IdentityReference -eq $sid -and $rules[0].AccessControlType -eq 'Allow' -and $rules[0].FileSystemRights -eq 'FullControl'
    [Console]::Write($private)
  `;
  const result = execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, OVERNIGHT_TEST_FILE: file, OVERNIGHT_TEST_WIDEN: widen ? "yes" : "no" }, encoding: "utf8", windowsHide: true,
  });
  return result === "True";
}

test("private checkpoints remain owner-only across atomic Unicode writes", t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-permissions-"));
  const file = join(dir, "fixture.json");
  t.after(() => { for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry)); rmdirSync(dir); });
  for (const value of ["public fixture α", "updated fixture é 𠮷"]) {
    writePrivateFile(file, value);
    assert(fixturePermissions(file), "A checkpoint needs an owner-only ACL or mode");
    assert.equal(readPrivateFile(file), value);
    assert.deepEqual(readdirSync(dir), ["fixture.json"]);
  }
});

test("loading a checkpoint with a second reader fails closed", t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-permissions-"));
  const file = join(dir, "fixture.json");
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  writeFileSync(file, "public synthetic fixture", { mode: 0o600 });
  assert.equal(fixturePermissions(file, true), false);
  assert.throws(() => readPrivateFile(file), /private|owner-only/i);
});

test("a durable publication failure is reported before the caller can proceed", t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-durability-"));
  const path = join(dir, "fixture");
  if (process.platform === "win32") {
    mkdirSync(path);
    t.after(() => { rmdirSync(path); rmdirSync(dir); });
    assert.throws(() => writePrivateFile(path, "public fixture"), /publication/);
    assert.deepEqual(readdirSync(dir), ["fixture"]);
  } else {
    t.after(() => { if (existsSync(path)) unlinkSync(path); rmdirSync(dir); });
    const original = fs.fsyncSync;
    const order: string[] = [];
    const mock = t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fs.fstatSync(fd).isDirectory()) {
        assert(existsSync(path), "Publish before synchronizing the directory");
        order.push("directory");
        throw new Error("Synthetic directory sync failure");
      }
      order.push("file");
      return original(fd);
    });
    syncBuiltinESMExports();
    try { assert.throws(() => writePrivateFile(path, "public fixture"), /Synthetic directory sync failure/); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(order, ["file", "directory"]);
  }
});

if (process.platform !== "win32") test("POSIX checks newly created permissions before writing a checkpoint", t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-mode-"));
  const file = join(dir, "fixture");
  t.after(() => { for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry)); rmdirSync(dir); });
  const actualStat = fs.fstatSync;
  const insecureMode = t.mock.method(fs, "fstatSync", (fd: number) => {
    const value = actualStat(fd);
    value.mode |= 0o004;
    return value;
  });
  const write = t.mock.method(fs, "writeFileSync");
  syncBuiltinESMExports();
  try {
    assert.throws(() => writePrivateFile(file, "public fixture"), /private|owner/i);
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    insecureMode.mock.restore(); write.mock.restore(); syncBuiltinESMExports();
  }
});
