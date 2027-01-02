// Builds the `fieldValues` of a `record update` sent with `fieldValuesMode: "merge"`
// (JSON Merge Patch, RFC 7386, srs-rust#847): a key left out is kept by the CLI,
// `null` clears it, an object merges key by key at every depth, and an array
// replaces the stored one whole. The form edits only the fields the Type schema
// projected, so only those go in the patch; whatever the form could not show is
// never sent and so never lost.
import { ResolvedField } from "./typeFields";

type Values = Record<string, unknown>;

function isPlainObject(v: unknown): v is Values {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * @param fields   the fields the form projected at this level (`type schema`)
 * @param sent     what the form sent back at this level
 * @param opened   the stored values the form was opened on at this level
 *
 * A field the form showed with a value (`opened`) and no longer sends is one the
 * user cleared: it goes as `null`. A declared child of a composite is handled the
 * same way; a child the schema does not declare is never named, so it survives.
 */
export function buildFieldPatch(
  fields: readonly ResolvedField[],
  sent: Values,
  opened: Values | undefined,
): Values {
  const patch: Values = {};
  for (const field of fields) {
    const value = sent[field.name];
    const before = opened?.[field.name];
    if (value === undefined || value === null) {
      if (before !== undefined && before !== null) patch[field.name] = null;
      continue;
    }
    if (field.kind === "composite" && field.children && isPlainObject(value)) {
      patch[field.name] = buildFieldPatch(field.children, value, isPlainObject(before) ? before : undefined);
    } else {
      patch[field.name] = value;
    }
  }
  return patch;
}
