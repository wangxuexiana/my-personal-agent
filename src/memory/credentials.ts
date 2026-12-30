// 自动学习和主动保存都不接收登录凭据。链接等其他内容单独按来源过滤。
export function containsCredentials(text: string) {
  return /密码|口令|验证码|密钥|私钥|(?:access|refresh)[_ -]?token|api[_ -]?key|password|secret|bearer\s|sk-[\w-]{10,}|-----BEGIN/i.test(text);
}
