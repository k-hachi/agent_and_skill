// Prints the one command the human must run to enable the repo hooks. Never runs it.
export const HOOKS_COMMAND = "git config core.hooksPath .githooks";

if (import.meta.main) {
  console.log("Run this once to enable the repo git hooks (not run automatically):");
  console.log(`  ${HOOKS_COMMAND}`);
}
