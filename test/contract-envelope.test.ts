import { expect, test } from "bun:test";

import { exitCodes } from "../src/contract/exit-codes.js";
import {
  envelopeFor,
  OpumError,
  success,
  toErrorEnvelope,
  toUncaughtEnvelope,
} from "../src/contract/envelope.js";

/**
 * OCORE-4: the envelopes and their diagnostics (opum-doc command-contract §2 and
 * §5). Every assertion traces to the spec text:
 * - P1 (DEC-333 point 1): Core emits exactly §2's four fields; the extension
 *   mechanism carries extra keys and keeps `principal` last.
 * - P3 (DEC-333 point 3, §5): `uncaught` is the separate UncaughtEnvelope,
 *   `{ error_type, message, principal }`, no hint/input.
 * - P4 (DEC-333 point 4, §5): the error projector emits `input` only for a
 *   non-null, non-array object; single-lines message/hint; omits an empty hint.
 * - P5 (DEC-333 point 5, §2): per-kind schemaVersion override, default 1; the
 *   non-empty-string `kind` and object/array `data` runtime rule.
 */

// --- P1: exactly the four contract fields, principal last ------------------

test("success with no options is exactly the four contract fields, principal last", () => {
  const envelope = success("task.view", { id: "OCORE-4" });
  expect(envelope).toEqual({
    schemaVersion: 1,
    kind: "task.view",
    data: { id: "OCORE-4" },
    principal: null,
  });
  expect(Object.keys(envelope)).toEqual([
    "schemaVersion",
    "kind",
    "data",
    "principal",
  ]);
});

test("success carries data by reference, without copying it", () => {
  const data = { id: "OCORE-4" };
  expect(success("task.view", data).data).toBe(data);
});

test("success accepts an array payload", () => {
  const envelope = success("task.list", [{ id: "a" }]);
  expect(envelope.data).toEqual([{ id: "a" }]);
  expect(Object.keys(envelope)).toEqual([
    "schemaVersion",
    "kind",
    "data",
    "principal",
  ]);
});

// --- P1: extension mechanism keeps principal last ---------------------------

test("success carries an extension key and keeps principal last", () => {
  const envelope = success(
    "task.view",
    { id: "x" },
    { extensions: { contractVersion: 1 } },
  );
  expect((envelope as unknown as Record<string, unknown>).contractVersion).toBe(1);
  expect(Object.keys(envelope)).toEqual([
    "schemaVersion",
    "kind",
    "data",
    "contractVersion",
    "principal",
  ]);
});

test("success throws when an extension shadows any contract key", () => {
  for (const key of ["schemaVersion", "kind", "data", "principal"])
    expect(() =>
      success("task.view", {}, { extensions: { [key]: "x" } }),
    ).toThrow();
});

test("success refuses a '__proto__' extension key by name and does not pollute the prototype", () => {
  // A computed key and JSON.parse both create a real OWN enumerable "__proto__",
  // unlike an object-literal `__proto__`, which would set the prototype instead.
  const computed = { ["__proto__"]: { polluted: true } } as Record<
    string,
    unknown
  >;
  expect(Object.keys(computed)).toContain("__proto__");
  expect(() => success("task.view", {}, { extensions: computed })).toThrow(
    /__proto__/,
  );

  const parsed = JSON.parse('{"__proto__": {"polluted": true}}') as Record<
    string,
    unknown
  >;
  expect(() => success("task.view", {}, { extensions: parsed })).toThrow(
    /__proto__/,
  );

  // The refusal happens before any assignment, so Object.prototype is intact.
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

// --- P5: per-kind schemaVersion override map -------------------------------

test("success defaults schemaVersion to 1", () => {
  expect(success("a.b", {}).schemaVersion).toBe(1);
});

test("success applies a per-kind schemaVersion override, keeping the field order", () => {
  const envelope = success("task.view", {}, { schemaVersions: { "task.view": 2 } });
  expect(envelope.schemaVersion).toBe(2);
  expect(Object.keys(envelope)).toEqual([
    "schemaVersion",
    "kind",
    "data",
    "principal",
  ]);
});

// --- P5: the non-empty-string kind / object-or-array data runtime rule -----

test("success rejects an empty or non-string kind (§2 runtime rule)", () => {
  expect(() => success("", {})).toThrow();
  // @ts-expect-error kind must be a string — non-string is rejected at runtime too
  expect(() => success(undefined, {})).toThrow();
});

test("success rejects null or primitive data (§2 runtime rule)", () => {
  // @ts-expect-error data must be an object or array — null is rejected at runtime too
  expect(() => success("a.b", null)).toThrow();
  // @ts-expect-error data must be an object or array — a primitive is rejected too
  expect(() => success("a.b", "x")).toThrow();
});

// --- P3: the separate uncaught envelope ------------------------------------

test("toUncaughtEnvelope builds the separate uncaught envelope, principal last", () => {
  const envelope = toUncaughtEnvelope(new Error("boom"));
  expect(envelope).toEqual({
    error_type: "uncaught",
    message: "boom",
    principal: null,
  });
  expect(Object.keys(envelope)).toEqual(["error_type", "message", "principal"]);
});

test("toUncaughtEnvelope derives a message from a non-Error throw", () => {
  expect(toUncaughtEnvelope("plain failure").message).toBe("plain failure");
});

test("toUncaughtEnvelope single-lines a multi-line message (matches toErrorEnvelope)", () => {
  expect(toUncaughtEnvelope(new Error("line one\nline two")).message).toBe(
    "line one line two",
  );
});

// --- REQUIRED 2: toUncaughtEnvelope never throws on a hostile throw --------

const FALLBACK = "uncaught error (message unavailable)";

test("toUncaughtEnvelope coerces a non-string Error.message to a string", () => {
  const error = new Error("boom");
  error.message = 42 as unknown as string;
  expect(toUncaughtEnvelope(error).message).toBe("42");
});

test("toUncaughtEnvelope never throws on a null-prototype object", () => {
  const value = Object.create(null) as Record<string, unknown>;
  expect(() => toUncaughtEnvelope(value)).not.toThrow();
  expect(toUncaughtEnvelope(value).message).toBe(FALLBACK);
});

test("toUncaughtEnvelope never throws when toString throws", () => {
  const value = {
    toString() {
      throw new Error("no string for you");
    },
  };
  expect(() => toUncaughtEnvelope(value)).not.toThrow();
  expect(toUncaughtEnvelope(value).message).toBe(FALLBACK);
});

test("toUncaughtEnvelope never throws on a revoked Proxy", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(() => toUncaughtEnvelope(proxy)).not.toThrow();
  const envelope = toUncaughtEnvelope(proxy);
  expect(envelope.message).toBe(FALLBACK);
  expect(Object.keys(envelope)).toEqual(["error_type", "message", "principal"]);
});

// --- envelopeFor: the one dispatch seam, never throws ----------------------

test("envelopeFor projects an OpumError to its diagnostic envelope and code", () => {
  const report = envelopeFor(new OpumError("conflict", "busy", { hint: "retry" }));
  expect(report.exitCode).toBe(exitCodes.conflict);
  expect(report.envelope).toEqual({
    error_type: "conflict",
    message: "busy",
    hint: "retry",
    principal: null,
  });
});

test("envelopeFor maps every OpumError type to its code 2/3/4/5/6/6/7", () => {
  const types = [
    "usage",
    "not_found",
    "denied",
    "conflict",
    "validation",
    "drift",
    "indeterminate",
  ] as const;
  expect(types.map((t) => envelopeFor(new OpumError(t, "x")).exitCode)).toEqual([
    2, 3, 4, 5, 6, 6, 7,
  ]);
});

test("envelopeFor projects a plain Error to the uncaught envelope and exit 1", () => {
  const report = envelopeFor(new Error("boom"));
  expect(report.exitCode).toBe(exitCodes.uncaught);
  expect(report.envelope.error_type).toBe("uncaught");
  expect(report.envelope.message).toBe("boom");
});

test("envelopeFor translates a bare string to the uncaught envelope and exit 1", () => {
  const report = envelopeFor("plain failure");
  expect(report.exitCode).toBe(1);
  expect(report.envelope).toEqual({
    error_type: "uncaught",
    message: "plain failure",
    principal: null,
  });
});

test("envelopeFor degrades a hostile OpumError instead of throwing", () => {
  // A throwing `hint` getter makes toErrorEnvelope raise; envelopeFor must catch
  // and project the same value as uncaught (exit 1), never escape the reporter.
  const hostile = new OpumError("usage", "typed but hostile");
  Object.defineProperty(hostile, "hint", {
    get() {
      throw new Error("hint getter raised");
    },
  });
  expect(() => envelopeFor(hostile)).not.toThrow();
  const report = envelopeFor(hostile);
  expect(report.exitCode).toBe(exitCodes.uncaught);
  expect(report.envelope.error_type).toBe("uncaught");
  expect(report.envelope.message).toBe("typed but hostile");
});

test("envelopeFor never throws on hostile throws: null-proto, throwing toString, revoked Proxy, non-string message", () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  const throwingToString = {
    toString() {
      throw new Error("nope");
    },
  };
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const nonStringMessage = new Error("x");
  nonStringMessage.message = 42 as unknown as string;

  for (const thrown of [nullProto, throwingToString, proxy]) {
    expect(() => envelopeFor(thrown)).not.toThrow();
    const report = envelopeFor(thrown);
    expect(report.exitCode).toBe(exitCodes.uncaught);
    expect(report.envelope).toEqual({
      error_type: "uncaught",
      message: FALLBACK,
      principal: null,
    });
  }

  const coerced = envelopeFor(nonStringMessage);
  expect(coerced.exitCode).toBe(exitCodes.uncaught);
  expect(coerced.envelope.message).toBe("42");
});

// --- P4: the input projector rule and hint handling ------------------------

test("toErrorEnvelope orders error_type, message, hint, input, principal", () => {
  const envelope = toErrorEnvelope(
    new OpumError("validation", "bad", { hint: "fix it", input: { id: 1 } }),
  );
  expect(Object.keys(envelope)).toEqual([
    "error_type",
    "message",
    "hint",
    "input",
    "principal",
  ]);
});

test("toErrorEnvelope includes input only for a non-null, non-array object", () => {
  // Omitted: absent, null, array, primitive.
  expect(toErrorEnvelope(new OpumError("usage", "x"))).not.toHaveProperty(
    "input",
  );
  expect(
    toErrorEnvelope(new OpumError("usage", "x", { input: null })),
  ).not.toHaveProperty("input");
  expect(
    toErrorEnvelope(new OpumError("usage", "x", { input: [1, 2] })),
  ).not.toHaveProperty("input");
  expect(
    toErrorEnvelope(new OpumError("usage", "x", { input: 42 })),
  ).not.toHaveProperty("input");
  expect(
    toErrorEnvelope(new OpumError("usage", "x", { input: "s" })),
  ).not.toHaveProperty("input");
  // Included: a plain object.
  expect(
    toErrorEnvelope(new OpumError("usage", "x", { input: { a: 1 } })),
  ).toHaveProperty("input", { a: 1 });
});

test("toErrorEnvelope single-lines message and hint (newlines become spaces)", () => {
  const envelope = toErrorEnvelope(
    new OpumError("usage", "line one\nline two", { hint: "a\nb" }),
  );
  expect(envelope.message).toBe("line one line two");
  expect(envelope.hint).toBe("a b");
});

test("toErrorEnvelope omits an empty hint, including one that is only whitespace", () => {
  expect(toErrorEnvelope(new OpumError("usage", "x", { hint: "" }))).not.toHaveProperty(
    "hint",
  );
  expect(
    toErrorEnvelope(new OpumError("usage", "x", { hint: "  \n " })),
  ).not.toHaveProperty("hint");
});

test("toErrorEnvelope keeps the classifiable error_type and principal last", () => {
  const envelope = toErrorEnvelope(new OpumError("denied", "no"));
  expect(envelope.error_type).toBe("denied");
  expect(Object.keys(envelope).at(-1)).toBe("principal");
});
