import { describe, expect, test } from "bun:test";
import { isSensitivePath, redact, scanText } from "./secret-rules.ts";

// Fixtures are assembled at runtime so this file never contains a literal secret.
const fake = {
  aws: ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
  github: ["ghp_", "a".repeat(36)].join(""),
  pem: ["-----BEGIN ", "RSA PRIVATE KEY-----"].join(""),
  steam: ["steam_api_key = ", "0123456789ABCDEF0123456789ABCDEF"].join(""),
  generic: ['password = "', "hunter2hunter2", '"'].join(""),
};

describe("scanText", () => {
  test.each([
    ["aws-access-key", fake.aws],
    ["github-token", fake.github],
    ["private-key", fake.pem],
    ["steam-web-api-key", fake.steam],
    ["generic-assignment", fake.generic],
  ])("detects %s", (ruleId, line) => {
    const findings = scanText(`ok\n${line}\n`);
    expect(findings.map((f) => f.ruleId)).toContain(ruleId);
    expect(findings[0].line).toBe(2);
  });

  test("ignores ordinary code", () => {
    expect(scanText('const password = process.env.PASSWORD;\nconst dice = 6;')).toEqual([]);
  });

  test("ignores placeholder values", () => {
    expect(scanText('api_key: "${STEAM_KEY}"')).toEqual([]);
  });

  test("honours the allow marker", () => {
    expect(scanText(`${fake.aws} // secret-scan:allow`)).toEqual([]);
  });

  test("never echoes the full secret", () => {
    const [finding] = scanText(fake.github);
    expect(finding.excerpt).not.toContain(fake.github);
  });
});

describe("isSensitivePath", () => {
  test.each([".env", "config/.env.local", "certs/server.pem", "steam/config.vdf", "ssfn123456", "C:\\x\\id_rsa"])(
    "%s is sensitive",
    (p) => expect(isSensitivePath(p)).toBe(true),
  );

  test.each([".env.example", "src/env.ts", "README.md", "app_build.vdf"])("%s is not sensitive", (p) =>
    expect(isSensitivePath(p)).toBe(false),
  );
});

describe("redact", () => {
  test("masks short values completely", () => expect(redact("abc")).toBe("****"));
});
