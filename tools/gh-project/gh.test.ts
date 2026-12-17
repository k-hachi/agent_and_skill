import { expect, test } from "bun:test";
import { projectTarget } from "./gh.ts";

// @US-portable-ticket-ops
test("ticket operations can target another repository and project owner", () => {
  expect(projectTarget({
    GH_TICKET_REPO: "example-org/sample",
    GH_PROJECT_OWNER: "example-team",
    GH_PROJECT_NUMBER: "17",
  })).toEqual({ repo: "example-org/sample", owner: "example-team", number: 17 });
});

test("missing or invalid configuration cannot select a GitHub target", () => {
  expect(() => projectTarget({})).toThrow("GH_TICKET_REPO");
  expect(() => projectTarget({ GH_TICKET_REPO: "https://github.com/example/sample" })).toThrow("GH_TICKET_REPO");
  expect(() => projectTarget({ GH_TICKET_REPO: "example/sample", GH_PROJECT_NUMBER: "0" })).toThrow("GH_PROJECT_NUMBER");
});
