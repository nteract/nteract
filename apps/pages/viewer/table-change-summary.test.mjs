// What History says about an edit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changeSummary } from "./table-change-summary.ts";

const line = (counts, rows = [], rest = {}) =>
  changeSummary({
    seq: 2,
    at: 0,
    actor: { principal: "user:a", name: "Ada", agent: null },
    counts: { inserted: 0, updated: 0, unchanged: 0, deleted: 0, ...counts },
    undoes: null,
    ...(rows.length && {
      rows: rows.map(([change, name], index) => ({ row_id: `r${index}`, name, change })),
    }),
    ...rest,
  });

test("a small edit names its rows", () => {
  assert.equal(line({ updated: 1 }, [["updated", "Baseline"]]), "Changed “Baseline”");
  assert.equal(
    line({ inserted: 1, deleted: 2 }, [
      ["deleted", "A"],
      ["inserted", "C"],
      ["deleted", "B"],
    ]),
    "Added “C”, deleted “A” and “B”",
  );
  assert.equal(line({ updated: 1 }, [["updated", "B"]], { undoes: 4 }), "Undid change to “B”");
});

test("rows are counted unless every one of them has a name", () => {
  assert.equal(line({ updated: 220 }), "Changed 220 rows");
  assert.equal(line({ deleted: 1 }), "Deleted 1 row");
  assert.equal(
    line({ updated: 2 }, [
      ["updated", "A"],
      ["updated", null],
    ]),
    "Changed 2 rows",
  );
  assert.equal(line({ updated: 2 }, [["updated", "A"]], { undoes: 4 }), "Undid change 4");
  assert.equal(line({}), "Changed columns or the title");
  assert.equal(line({ inserted: 10 }, [], { seq: 1 }), "Made the table with 10 rows");
});
