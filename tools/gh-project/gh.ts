// Shared gh CLI runner. Tools take a `Runner` so tests can inject fixtures instead of calling GitHub.
export type ProjectTarget = { repo: string; owner: string; number: number };

export function projectTarget(env: Record<string, string | undefined> = process.env): ProjectTarget {
  const repo = env.GH_TICKET_REPO;
  if (!repo || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("GH_TICKET_REPO must be set to OWNER/REPO");
  }
  const owner = env.GH_PROJECT_OWNER ?? repo.split("/")[0];
  if (!/^[A-Za-z0-9-]+$/.test(owner)) throw new Error("GH_PROJECT_OWNER must be a GitHub owner");
  const raw = env.GH_PROJECT_NUMBER ?? "";
  const number = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(number)) {
    throw new Error("GH_PROJECT_NUMBER must be a positive integer");
  }
  return { repo, owner, number };
}

export type Runner = (args: string[]) => string;

export const ghRunner: Runner = (args) => {
  const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString().trim();
};
