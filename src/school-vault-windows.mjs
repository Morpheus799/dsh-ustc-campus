import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { managerError, runProcess } from './school-vault-core.mjs';

// Fixed script.  The credential itself only ever travels through stdin/stdout
// pipes; it is never placed in argv, the environment or a temporary file.
// `-EncodedCommand` carries this script, not the secret.
const POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;

namespace DshVault {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Credential {
    public uint Flags;
    public uint Type;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
    [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
    [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
  }

  public static class Native {
    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredWrite(ref Credential credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll")]
    public static extern void CredFree(IntPtr credential);
  }
}
'@

try {
  $utf8 = [System.Text.UTF8Encoding]::new($false)
  [Console]::InputEncoding = $utf8
  [Console]::OutputEncoding = $utf8
  Add-Type -TypeDefinition $source -Language CSharp
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $op = [string]$request.op
  $target = [string]$request.target
  if ($op -notin @('read', 'exists', 'write', 'delete')) { throw 'op' }
  if ($target -notmatch '^[A-Za-z0-9._:/-]{1,512}$') { throw 'target' }

  $result = $null
  if ($op -eq 'write') {
    $username = [string]$request.username
    $password = [string]$request.password
    if ($username.Length -lt 1 -or $username.Length -gt 512) { throw 'username' }
    if ($password.Length -lt 1 -or $password.Length -gt 1024) { throw 'password' }
    $bytes = [System.Text.Encoding]::Unicode.GetBytes($password)
    $blob = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
    try {
      [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $blob, $bytes.Length)
      $credential = [DshVault.Credential]::new()
      $credential.Type = 1
      $credential.TargetName = $target
      $credential.UserName = $username
      $credential.Persist = 2
      $credential.CredentialBlobSize = [uint32]$bytes.Length
      $credential.CredentialBlob = $blob
      if (-not [DshVault.Native]::CredWrite([ref]$credential, 0)) { throw 'write' }
    } finally {
      [System.Runtime.InteropServices.Marshal]::FreeHGlobal($blob)
    }
    $result = [ordered]@{ ok = $true; found = $true }
  } elseif ($op -eq 'delete') {
    if ([DshVault.Native]::CredDelete($target, 1, 0)) {
      $result = [ordered]@{ ok = $true; found = $true }
    } else {
      $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      if ($code -eq 1168) { $result = [ordered]@{ ok = $true; found = $false } }
      else { throw 'delete' }
    }
  } else {
    $pointer = [IntPtr]::Zero
    if (-not [DshVault.Native]::CredRead($target, 1, 0, [ref]$pointer)) {
      $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      if ($code -eq 1168) { $result = [ordered]@{ ok = $true; found = $false } }
      else { throw 'read' }
    } else {
      try {
        $credential = [System.Runtime.InteropServices.Marshal]::PtrToStructure($pointer, [type][DshVault.Credential])
        if ($op -eq 'exists') {
          $result = [ordered]@{ ok = $true; found = $true }
        } else {
          $size = [int]$credential.CredentialBlobSize
          if ($size -lt 0 -or $size -gt 2560) { throw 'blob' }
          $bytes = New-Object byte[] $size
          if ($size -gt 0) {
            [System.Runtime.InteropServices.Marshal]::Copy($credential.CredentialBlob, $bytes, 0, $size)
          }
          $result = [ordered]@{
            ok = $true
            found = $true
            username = [string]$credential.UserName
            password = [System.Text.Encoding]::Unicode.GetString($bytes)
          }
        }
      } finally {
        [DshVault.Native]::CredFree($pointer)
      }
    }
  }
  [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))
} catch {
  [Console]::Out.WriteLine(([ordered]@{ ok = $false } | ConvertTo-Json -Compress))
}
`;

const ENCODED_SCRIPT = Buffer.from(POWERSHELL_SCRIPT, 'utf16le').toString('base64');

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

async function invoke(run, request) {
  const { code, stdout } = await run({
    command: powershellPath(),
    args: [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', ENCODED_SCRIPT
    ],
    input: JSON.stringify(request)
  });
  if (code !== 0) throw managerError();
  let data;
  try { data = JSON.parse(stdout.toString('utf8').trim()); } catch { throw managerError(); }
  if (!data || data.ok !== true || typeof data.found !== 'boolean') throw managerError();
  return data;
}

/** Windows Credential Manager, one generic credential per profile target. */
export function createWindowsBackend({ run = runProcess, available = existsSync(powershellPath()) } = {}) {
  return {
    available,
    async read(service) {
      const data = await invoke(run, { op: 'read', target: service });
      if (data.found !== true) return null;
      if (typeof data.username !== 'string' || typeof data.password !== 'string') throw managerError();
      return { username: data.username, password: data.password };
    },
    async write(service, credentials) {
      await invoke(run, { op: 'write', target: service, ...credentials });
    },
    async exists(service) {
      return (await invoke(run, { op: 'exists', target: service })).found === true;
    },
    async remove(service) {
      return (await invoke(run, { op: 'delete', target: service })).found === true;
    }
  };
}
