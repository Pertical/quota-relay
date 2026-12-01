import assert from "node:assert/strict";
import { test } from "node:test";
import { groupByProject } from "../shared/group";

test("sessions are grouped under their project in first-seen order", () => {
  const groups = groupByProject([
    { id: "a", projectName: "quota-relay" },
    { id: "b", projectName: "Release Planning" },
    { id: "c", projectName: "quota-relay" },
    { id: "d", projectName: null },
  ]);

  assert.deepEqual(
    groups.map((group) => [group.projectName, group.jobs.map((job) => job.id)]),
    [
      ["quota-relay", ["a", "c"]],
      ["Release Planning", ["b"]],
      [null, ["d"]],
    ],
  );
});

test("an empty waiting list has no groups", () => {
  assert.deepEqual(groupByProject([]), []);
});
