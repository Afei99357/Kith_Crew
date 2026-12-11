// The login link of a Kith-owned provider folder (page homes, agent homes): the folder links the
// user's one login file; a login the CLI refreshed by rename is written back, then the link is
// restored. Uses stand-in folders, never the user's own.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HarnessError } from "@kith/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexAccount, syncLinkedLogin } from "../apps/server/src/sandbox/login-link.js";

describe("the login link of a Kith-owned provider folder", () => {
  let dir: string;
  let home: string;
  let credential: string;
  let entry: string;
  const signIn = () => new HarnessError("PROFILE_NOT_AUTHENTICATED", "Sign in first.");
  const sync = (accountOf?: (login: Record<string, unknown>) => string | null) =>
    syncLinkedLogin({
      entry,
      credential,
      trashParent: dir,
      signIn,
      ...(accountOf ? { accountOf } : {}),
    });
  /** What the CLI does when it refreshes its login: a new file renamed over the link. */
  const refresh = (login: object, ageSeconds = 0) => {
    rmSync(entry, { force: true });
    writeFileSync(entry, JSON.stringify(login));
    const when = Date.now() / 1000 - ageSeconds;
    utimesSync(entry, when, when);
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kith-login-link-"));
    home = path.join(dir, "home");
    mkdirSync(home);
    const real = path.join(dir, "real");
    mkdirSync(real);
    credential = path.join(real, "auth.json");
    writeFileSync(credential, JSON.stringify({ token: "old" }));
    const past = Date.now() / 1000 - 3600;
    utimesSync(credential, past, past);
    entry = path.join(home, "auth.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a login the CLI refreshes just as Kith relinks is written back on a second try", () => {
    let raced = false;
    const outcome = syncLinkedLogin({
      entry,
      credential,
      trashParent: dir,
      signIn,
      beforeLink: () => {
        if (raced) return;
        raced = true;
        writeFileSync(entry, JSON.stringify({ token: "fresh" }));
      },
    });
    expect(outcome).toEqual({ result: "written-back" });
    expect(readlinkSync(entry)).toBe(credential);
    expect(JSON.parse(readFileSync(credential, "utf8"))).toEqual({ token: "fresh" });
  });

  it("links a missing entry", () => {
    expect(sync()).toEqual({ result: "relinked" });
    expect(readlinkSync(entry)).toBe(credential);
  });

  it("leaves an intact link alone", () => {
    symlinkSync(credential, entry);
    expect(sync()).toEqual({ result: "unchanged" });
  });

  it("writes a newer login the CLI left back to your file, then restores the link", () => {
    symlinkSync(credential, entry);
    refresh({ token: "new" });
    expect(sync()).toEqual({ result: "written-back" });
    expect(JSON.parse(readFileSync(credential, "utf8"))).toEqual({ token: "new" });
    expect(lstatSync(entry).isSymbolicLink()).toBe(true);
    expect(readlinkSync(entry)).toBe(credential);
  });

  it("refuses an older login and restores the link", () => {
    refresh({ token: "older" }, 7200);
    expect(sync().result).toBe("refused");
    expect(JSON.parse(readFileSync(credential, "utf8"))).toEqual({ token: "old" });
    expect(readlinkSync(entry)).toBe(credential);
  });

  it("refuses a login of another account", () => {
    writeFileSync(credential, JSON.stringify({ tokens: { account_id: "a" } }));
    utimesSync(credential, Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);
    refresh({ tokens: { account_id: "b" } });
    const result = sync(codexAccount);
    expect(result.result).toBe("refused");
    expect(JSON.stringify(result)).not.toContain("account_id");
    expect(JSON.parse(readFileSync(credential, "utf8"))).toEqual({ tokens: { account_id: "a" } });
  });

  it("replaces a link that points elsewhere, leaving its target alone", () => {
    const other = path.join(dir, "other.json");
    writeFileSync(other, "{}");
    symlinkSync(other, entry);
    expect(sync().result).toBe("refused");
    expect(readlinkSync(entry)).toBe(credential);
    expect(readFileSync(other, "utf8")).toBe("{}");
  });

  it("throws the sign-in error when you have no login", () => {
    rmSync(credential);
    expect(() => sync()).toThrow("Sign in first.");
  });

  it("two sessions of one folder: a refreshed login reaches your file once, intact", () => {
    symlinkSync(credential, entry);
    refresh({ token: "new" });
    expect(sync().result).toBe("written-back");
    // The other session's end runs the same sync: the link is intact, nothing more is written.
    expect(sync()).toEqual({ result: "unchanged" });
    expect(JSON.parse(readFileSync(credential, "utf8"))).toEqual({ token: "new" });
    expect(existsSync(entry)).toBe(true);
  });
});
