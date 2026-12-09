import { expect, test } from "bun:test";

import { diagnostic, success } from "../src/contract/envelope.js";

/**
 * OCORE-4: the envelopes' common fields and their KEY ORDER (opum-doc
 * command-contract §2/§5). `principal` must be the last top-level key of both
 * the success and the diagnostic envelope, so these pin `Object.keys`, not just
 * value equality.
 */

test("success builds the four common fields with principal last", () => {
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

test("diagnostic builds error_type/message/principal with principal last", () => {
  const envelope = diagnostic("denied", "no");
  expect(envelope).toEqual({
    error_type: "denied",
    message: "no",
    principal: null,
  });
  expect(Object.keys(envelope)).toEqual([
    "error_type",
    "message",
    "principal",
  ]);
});

test("diagnostic places an optional hint between message and principal", () => {
  const envelope = diagnostic("not_found", "missing", {
    hint: "check the path",
  });
  expect(Object.keys(envelope)).toEqual([
    "error_type",
    "message",
    "hint",
    "principal",
  ]);
  expect(envelope.hint).toBe("check the path");
});

test("diagnostic omits an absent hint", () => {
  expect(diagnostic("usage", "bad", {})).toEqual({
    error_type: "usage",
    message: "bad",
    principal: null,
  });
  expect(Object.keys(diagnostic("usage", "bad"))).toEqual([
    "error_type",
    "message",
    "principal",
  ]);
});
