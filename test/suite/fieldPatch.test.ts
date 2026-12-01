import * as assert from "assert";
import { buildFieldPatch } from "../../src/cli/fieldPatch";
import { ResolvedField } from "../../src/cli/typeFields";

function f(name: string, kind: ResolvedField["kind"], children?: ResolvedField[]): ResolvedField {
  return { name, displayLabel: name, order: 0, required: false, kind, children };
}

describe("buildFieldPatch", () => {
  const schema = [f("title", "scalar"), f("meta", "composite", [f("a", "scalar"), f("b", "scalar")])];

  it("names only projected fields, so an undeclared top-level field is never sent", () => {
    assert.deepStrictEqual(buildFieldPatch(schema, { title: "T" }, { title: "T", hidden: "x" }), { title: "T" });
  });

  it("sends null for a field the form showed and the user cleared, nothing for one that was always empty", () => {
    assert.deepStrictEqual(buildFieldPatch(schema, {}, { title: "T" }), { title: null });
  });

  it("recurses into a composite: an undeclared sub-key is not named, a cleared declared child is null", () => {
    const opened = { meta: { a: "1", b: "2", undeclared: "keep" } };
    assert.deepStrictEqual(buildFieldPatch(schema, { meta: { a: "9" } }, opened), { meta: { a: "9", b: null } });
  });
});
