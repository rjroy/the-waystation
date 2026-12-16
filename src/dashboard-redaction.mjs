// Redact before truncation or matching so credentials are neither returned nor matched.
export function redactDashboardText(text) {
  return text.replace(/\r\n?/g, "\n")
    .replace(/(?!\n)[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ")
    .replace(/-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n-]*PRIVATE KEY-----|$)/gi,
      (key) => key.replace(/[^\n]+/g, "[redacted]"))
    .replace(/\b(?:bearer[ \t]+|[\w.-]{0,128}(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|authorization)["']?[ \t]*[:=])[^\n]*/gi, "[redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)\S+/gi, "[redacted]")
    .replace(/(?:\b\w+:\/\/|(?<![\w.])(?:~?\/|[a-z]:[\\/]|\\\\))\S+/gi, "[redacted]");
}
