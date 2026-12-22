import { describe, expect, it } from "vitest";
import { COMMAND_ACTIONS, DEFAULT_MODE, isCommandAction, isServerMode, REPORT_PATH, strictestMode } from "../src/index.js";

describe("strictestMode", () => {
  it("keeps the stricter mode", () => {
    expect(strictestMode("execute", "dry-run")).toBe("dry-run");
    expect(strictestMode("execute", "execute")).toBe("execute");
    expect(strictestMode("read-only", "execute")).toBe("read-only");
    expect(strictestMode("dry-run", "read-only")).toBe("read-only");
  });

  it("counts a missing or unknown mode as the default", () => {
    expect(DEFAULT_MODE).toBe("dry-run");
    expect(strictestMode("execute", undefined)).toBe("dry-run");
    expect(strictestMode("execute", "root")).toBe("dry-run");
    expect(strictestMode(undefined, undefined)).toBe("dry-run");
  });
});

describe("guards", () => {
  it("knows the modes", () => {
    expect(isServerMode("execute")).toBe(true);
    expect(isServerMode("EXECUTE")).toBe(false);
    expect(isServerMode(undefined)).toBe(false);
  });

  it("knows the commands", () => {
    expect(COMMAND_ACTIONS).toEqual(["start", "stop", "restart", "restart-router"]);
    expect(isCommandAction("restart-router")).toBe(true);
    expect(isCommandAction("exec")).toBe(false);
  });

  it("reports to one path", () => {
    expect(REPORT_PATH).toBe("/api/agent/report");
  });
});
