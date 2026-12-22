import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { UnrecoverableError } from "bullmq";
import { EnvKeySessionCipher, type StorageState } from "@use-pith/core";
import { openSession, sealSession } from "../../src/sessionSealing.js";

const cipher = () => new EnvKeySessionCipher(new Map([[1, randomBytes(32)]]), 1);
const storageState: StorageState = {
  cookies: [],
  origins: [
    { origin: "https://x.test", localStorage: [{ name: "k", value: "plain-value" }] },
  ],
};

describe("session sealing", () => {
  it("round-trips through JSON without the plain session in the payload", () => {
    const c = cipher();
    const wire = JSON.stringify(sealSession({ url: "u", storageState }, c));
    expect(wire).not.toContain("plain-value");
    expect(wire).not.toContain("storageState");
    expect(openSession(JSON.parse(wire), c)).toEqual({ url: "u", storageState });
  });

  it("leaves payloads without a session unchanged and needs no cipher", () => {
    const sealed = sealSession<{ url: string; storageState?: StorageState }>({ url: "u" }, undefined);
    expect(sealed).toEqual({ url: "u" });
    expect(openSession(sealed, undefined)).toEqual({ url: "u" });
  });

  it("refuses to queue a session without a cipher", () => {
    expect(() => sealSession({ storageState }, undefined)).toThrow(/sessionCipher/);
  });

  it("fails without retry when the worker has no cipher or the wrong key", () => {
    const sealed = sealSession({ storageState }, cipher());
    expect(() => openSession(sealed, undefined)).toThrow(UnrecoverableError);
    expect(() => openSession(sealed, cipher())).toThrow(UnrecoverableError);
  });

  it("still opens a job queued before sessions were encrypted", () => {
    const old = JSON.parse(JSON.stringify({ url: "u", storageState }));
    expect(openSession(old, cipher())).toEqual({ url: "u", storageState });
    expect(openSession(old, undefined)).toEqual({ url: "u", storageState });
  });

  it("keeps session values out of its error messages", () => {
    const sealed = sealSession({ storageState }, cipher());
    for (const fail of [
      () => sealSession({ storageState }, undefined),
      () => openSession(sealed, undefined),
      () => openSession(sealed, cipher()),
    ]) {
      expect(fail).toThrow(/sessionCipher/);
      expect(fail).not.toThrow(/plain-value/);
    }
  });
});
