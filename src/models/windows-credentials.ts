import { spawnSync } from "node:child_process";
import { join } from "node:path";

// Windows DPAPI 将密钥绑定到当前登录用户。只通过标准输入传递，不放进命令行或日志。
export function protect(value: string, decrypt = false) {
  if (process.platform !== "win32") throw new Error("本机密钥保存需要 Windows。");
  const script = `$ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())
    $out=[Security.Cryptography.ProtectedData]::${decrypt ? "Unprotect" : "Protect"}($bytes,$null,'CurrentUser')
    [Console]::Write([Convert]::ToBase64String($out))`;
  const ps = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const result = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: decrypt ? value : Buffer.from(value).toString("base64"), encoding: "utf8", windowsHide: true, timeout: 8000,
  });
  if (result.status || !result.stdout) throw new Error("无法使用 Windows 密钥保护，请重新录入密钥。");
  return decrypt ? Buffer.from(result.stdout, "base64").toString() : result.stdout;
}
