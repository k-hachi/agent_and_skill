import { describe, expect, test } from "bun:test";
import { addRef } from "./prepare-commit-msg.ts";

describe("addRef", () => {
  test("appends a blank line and Refs #n on a ticket branch", () => {
    expect(addRef("Add scanner\n", "t/19-h09-commit-hook")).toBe("Add scanner\n\nRefs #19\n");
  });

  test("works when the message has no trailing newline", () => {
    expect(addRef("Add scanner", "t/19-h09-commit-hook")).toBe("Add scanner\n\nRefs #19\n");
  });

  test("trims trailing blank lines of the body before the ref", () => {
    expect(addRef("Add scanner\n\n\n", "t/20-h10-ci")).toBe("Add scanner\n\nRefs #20\n");
  });

  test("keeps the body lines and only adds the ref", () => {
    expect(addRef("Subject\n\nBody line 1\nBody line 2\n", "t/7-x")).toBe(
      "Subject\n\nBody line 1\nBody line 2\n\nRefs #7\n",
    );
  });

  test("is idempotent", () => {
    const once = addRef("Add scanner\n", "t/19-h09");
    expect(addRef(once, "t/19-h09")).toBe(once);
  });

  test("does not add a ref that is already present", () => {
    const msg = "Add scanner\n\nRefs #19\n";
    expect(addRef(msg, "t/19-h09")).toBe(msg);
  });

  test("a different issue number does not count as present", () => {
    expect(addRef("Add\n\nRefs #190\n", "t/19-h09")).toBe("Add\n\nRefs #190\n\nRefs #19\n");
  });

  test("leaves non-ticket branches unchanged", () => {
    for (const branch of ["main", "feature/x", "HEAD", "t/abc-x", "t/19", "xt/19-x"]) {
      expect(addRef("Add\n", branch)).toBe("Add\n");
    }
  });

  test("leaves merge messages unchanged", () => {
    const msg = "Merge branch 't/19-h09' into main\n";
    expect(addRef(msg, "t/19-h09")).toBe(msg);
  });

  test("leaves comment-only and empty messages unchanged", () => {
    const msg = "# Please enter the commit message\n# lines\n";
    expect(addRef(msg, "t/19-h09")).toBe(msg);
    expect(addRef("", "t/19-h09")).toBe("");
    expect(addRef("\n\n", "t/19-h09")).toBe("\n\n");
  });

  test("keeps git comment lines at the end, after the ref", () => {
    const msg = "Add scanner\n\n# Please enter the commit message.\n# Lines starting with '#' are ignored.\n";
    expect(addRef(msg, "t/19-h09")).toBe(
      "Add scanner\n\nRefs #19\n\n# Please enter the commit message.\n# Lines starting with '#' are ignored.\n",
    );
  });
});
