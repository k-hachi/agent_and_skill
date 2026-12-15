// Shared gh CLI runner. Tools take a `Runner` so tests can inject fixtures instead of calling GitHub.
export const REPO = "<OWNER>/<REPO>";
export const OWNER = "k-hachi";
export const PROJECT_NUMBER = 3;

export type Runner = (args: string[]) => string;

export const ghRunner: Runner = (args) => {
  const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
};
