import { CliClient } from "../../cli/CliClient";
import { GuideDoc, GuideTableBlock, SectionDoc } from "./guideTypes";

// The patch sent to `record update` in merge mode (RFC 7386): a field left out of it is
// kept by the CLI, and `null` clears one.
function set(target: Record<string, unknown>, name: string, value: string | undefined): void {
  target[name] = value !== undefined && value !== "" ? value : null;
}

function tableBlockToFieldValues(t: GuideTableBlock): Record<string, unknown> {
  const out: Record<string, unknown> = {
    columns: t.columns ?? [],
    rows: (t.rows ?? []).map((cells) => ({ cells })),
  };
  if (t.subheading) out.subheading = t.subheading;
  if (t.label) out.label = t.label;
  if (t.widths) out.widths = JSON.stringify(t.widths);
  return out;
}

function applySectionFields(fieldValues: Record<string, unknown>, section: SectionDoc): void {
  set(fieldValues, "heading", section.heading);
  set(fieldValues, "slug", section.slug);

  if (section.type === "text") {
    set(fieldValues, "body", section.body);
    set(fieldValues, "callout", section.callout);
  } else if (section.type === "list") {
    set(fieldValues, "body", section.body);
    set(fieldValues, "list-items", section.listItems);
    set(fieldValues, "outro", section.outro);
  } else if (section.type === "table") {
    set(fieldValues, "body", section.body);
    set(fieldValues, "outro", section.outro);
    if (section.tables !== undefined) fieldValues.tables = section.tables.map(tableBlockToFieldValues);
    if (section.items !== undefined) {
      fieldValues.items = section.items.map((item) => {
        const entry: Record<string, unknown> = { "item-body": item.body };
        if (item.term) entry["item-term"] = item.term;
        return entry;
      });
    }
  }
}

// Each record (the guide + every section) is independent — no shared state, no
// ordering requirement between them — so all saves run concurrently rather than
// paying N sequential update round-trips.
async function saveOne(
  cli: CliClient,
  repoPath: string,
  instanceId: string,
  apply: (fieldValues: Record<string, unknown>) => void,
): Promise<void> {
  // This editor models only a subset of each Type's fields, so it sends just the ones it
  // edited with `fieldValuesMode: "merge"`: every field it does not know about survives
  // the save, and the CLI applies the patch to the stored record itself.
  const fieldValues: Record<string, unknown> = {};
  apply(fieldValues);
  await cli.runOk<unknown>(repoPath, ["record", "update", instanceId], {
    stdin: JSON.stringify({ fieldValuesMode: "merge", fieldValues }),
  });
}

export async function saveGuide(
  cli: CliClient,
  repoPath: string,
  guide: GuideDoc,
): Promise<void> {
  const targets: Array<{ label: string; save: () => Promise<void> }> = [
    {
      label: `guide "${guide.title}"`,
      save: () =>
        saveOne(cli, repoPath, guide.guideInstanceId, (fv) => {
          set(fv, "slug", guide.slug);
          set(fv, "title", guide.title);
          set(fv, "subtitle", guide.subtitle);
          set(fv, "body", guide.body);
        }),
    },
    ...guide.sections.map((section, i) => ({
      label: `section ${i + 1} (${section.heading || section.instanceId})`,
      save: () => saveOne(cli, repoPath, section.instanceId, (fv) => applySectionFields(fv, section)),
    })),
  ];

  // Promise.all would fail on the first rejection while every other save keeps
  // running to completion in the background regardless (each is an independent
  // record, no shared state to roll back) — the caller's single error toast would
  // then name only one failing record while silently leaving the rest already
  // persisted. Wait for all of them and report exactly what happened.
  const results = await Promise.allSettled(targets.map((t) => t.save()));
  const failures = results
    .map((r, i) => ({ result: r, label: targets[i].label }))
    .filter((x): x is { result: PromiseRejectedResult; label: string } => x.result.status === "rejected");

  if (failures.length > 0) {
    const succeeded = targets.length - failures.length;
    const detail = failures.map(({ result, label }) => `${label}: ${String(result.reason)}`).join("; ");
    throw new Error(`${succeeded}/${targets.length} saved; failed — ${detail}`);
  }
}
