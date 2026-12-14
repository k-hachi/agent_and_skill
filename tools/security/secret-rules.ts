// Single source of truth for what counts as a secret; used by git hooks, the Copilot hook and CI.

export interface SecretRule {
  id: string;
  description: string;
  pattern: RegExp;
}

export interface SecretFinding {
  ruleId: string;
  description: string;
  line: number;
  excerpt: string;
}

export const SECRET_RULES: readonly SecretRule[] = [
  { id: "private-key", description: "PEM private key", pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  { id: "aws-access-key", description: "AWS access key id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: "github-token", description: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { id: "slack-token", description: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "google-api-key", description: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "openai-key", description: "OpenAI/Anthropic style API key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/ },
  {
    id: "steam-web-api-key",
    description: "Steam Web API key",
    pattern: /steam[\w.-]*(?:api)?[\w.-]*key\s*[:=]\s*["']?[0-9A-F]{32}\b/i,
  },
  {
    id: "generic-assignment",
    description: "Hard-coded credential assignment",
    pattern: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*["'][^"'\s$<{]{8,}["']/i,
  },
];

// Files whose mere presence is sensitive (Steam login cache, keystores, env files).
const SENSITIVE_PATH_RULES: readonly RegExp[] = [
  /(^|\/)\.env(\.[^/]*)?$/i,
  /\.(pem|p12|pfx|keystore|jks|key)$/i,
  /(^|\/)config\.vdf$/i,
  /(^|\/)ssfn[^/]*$/i,
  /(^|\/)id_(rsa|ecdsa|ed25519)$/i,
  /(^|\/)\.npmrc$/i,
];

const ALLOWED_PATH_RULES: readonly RegExp[] = [/(^|\/)\.env\.example$/i];

const ALLOW_MARKER = "secret-scan:allow";

export function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (ALLOWED_PATH_RULES.some((r) => r.test(normalized))) return false;
  return SENSITIVE_PATH_RULES.some((r) => r.test(normalized));
}

export function scanText(text: string, rules: readonly SecretRule[] = SECRET_RULES): SecretFinding[] {
  const findings: SecretFinding[] = [];
  text.split(/\r?\n/).forEach((content, index) => {
    if (content.includes(ALLOW_MARKER)) return;
    for (const rule of rules) {
      const match = rule.pattern.exec(content);
      if (match) {
        findings.push({ ruleId: rule.id, description: rule.description, line: index + 1, excerpt: redact(match[0]) });
      }
    }
  });
  return findings;
}

export function redact(value: string): string {
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}****${value.slice(-2)}`;
}
