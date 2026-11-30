import * as assert from "assert";
import {
  NavigatorTreeDataProvider,
  CompositionNode,
  CompositionSectionNode,
  EmptyNode,
} from "../../src/tree/NavigatorTreeDataProvider";

// Regression coverage for srs-vscode#119 workstream 2: the Navigator's
// composition section drill-down was rebuilt around the real `source.type`
// discriminant (container-subset / discovery-query) since the CLI's rename
// (DocumentView -> Composition, srs-rust PR #921/f7c9bfec) also collapsed
// away `semanticObjectType`, the field the old code keyed off of — making
// every section unexpandable regardless of the payload-key fix alone.

const REPO_PATH = "/repo";

class FakeCli {
  calls: string[][] = [];
  constructor(private readonly responses: Record<string, unknown>) {}
  async runOk<T>(_repoPath: string, args: string[]): Promise<T> {
    this.calls.push(args);
    const key = args.slice(0, 2).join(" ");
    if (key in this.responses) return this.responses[key] as T;
    throw new Error(`unexpected CLI call: ${args.join(" ")}`);
  }
}

function fakeRepoProvider(rootPath: string) {
  return {
    active: { rootPath, repositoryId: "r1" },
    onDidChangeActive: () => ({ dispose() { /* no-op */ } }),
  };
}

describe("NavigatorTreeDataProvider — composition sections", () => {
  it("a container-subset section resolves its members via container resolve-view", async () => {
    const cli = new FakeCli({
      "composition list": {
        compositions: [{ id: "comp-1", namespace: "com.ex", name: "guide-body-view", version: 1 }],
      },
      "composition get": {
        composition: {
          sections: [
            { sectionId: "guide-body", title: "Body", source: { type: "container-subset", containerId: "cont-1" } },
          ],
        },
      },
      "container resolve-view": {
        containerView: {
          members: [
            { instanceId: "rec-1", tier: 2, displayLabel: "P-01", isVisibleByDefault: true },
          ],
        },
      },
    });
    const nav = new NavigatorTreeDataProvider(cli as never, fakeRepoProvider(REPO_PATH) as never);
    nav.setMode("compositions");

    const roots = await nav.getChildren();
    assert.strictEqual(roots.length, 1);
    const comp = roots[0] as CompositionNode;
    assert.ok(comp instanceof CompositionNode);

    const sections = await nav.getChildren(comp);
    assert.strictEqual(sections.length, 1);
    const section = sections[0] as CompositionSectionNode;
    assert.ok(section instanceof CompositionSectionNode);
    assert.strictEqual(section.label, "Body");

    const records = await nav.getChildren(section);
    assert.strictEqual(records.length, 1);
    assert.strictEqual((records[0] as { label?: unknown }).label, "P-01");
    assert.ok(
      cli.calls.some((c) => c.join(" ") === "container resolve-view cont-1"),
      `expected a resolve-view call, got: ${JSON.stringify(cli.calls)}`,
    );
  });

  it("a discovery-query section resolves via record list --type namespace/name (not a UUID)", async () => {
    const cli = new FakeCli({
      "composition list": {
        compositions: [{ id: "comp-2", namespace: "com.ex", name: "problem-statements-document", version: 1 }],
      },
      "composition get": {
        composition: {
          sections: [
            {
              sectionId: "problem-set-root",
              title: "Problem statements",
              source: { type: "discovery-query", query: { typeNamespace: "com.ex.argument", typeName: "problem-set" } },
            },
          ],
        },
      },
      "record list": { records: [{ instanceId: "rec-2", displayLabel: "Problem statements" }] },
    });
    const nav = new NavigatorTreeDataProvider(cli as never, fakeRepoProvider(REPO_PATH) as never);
    nav.setMode("compositions");

    const [comp] = await nav.getChildren();
    const [section] = await nav.getChildren(comp);
    const records = await nav.getChildren(section);

    assert.strictEqual(records.length, 1);
    assert.ok(
      cli.calls.some((c) => c.join(" ") === "record list --type com.ex.argument/problem-set"),
      `expected a namespace/name --type call, got: ${JSON.stringify(cli.calls)}`,
    );
  });

  it("a section with no title falls back to its sectionId", async () => {
    const cli = new FakeCli({
      "composition list": {
        compositions: [{ id: "comp-3", namespace: "com.ex", name: "guide-body-view", version: 1 }],
      },
      "composition get": {
        composition: {
          sections: [{ sectionId: "guide-body", source: { type: "container-subset", containerId: "cont-1" } }],
        },
      },
    });
    const nav = new NavigatorTreeDataProvider(cli as never, fakeRepoProvider(REPO_PATH) as never);
    nav.setMode("compositions");

    const [comp] = await nav.getChildren();
    const [section] = await nav.getChildren(comp);
    assert.strictEqual((section as CompositionSectionNode).label, "guide-body");
  });

  it("a section with no resolvable source shape is a leaf, not silently expandable-but-empty", async () => {
    const cli = new FakeCli({
      "composition list": {
        compositions: [{ id: "comp-4", namespace: "com.ex", name: "weird-view", version: 1 }],
      },
      "composition get": {
        composition: { sections: [{ sectionId: "mystery", title: "Mystery", source: { type: "something-new" } }] },
      },
    });
    const nav = new NavigatorTreeDataProvider(cli as never, fakeRepoProvider(REPO_PATH) as never);
    nav.setMode("compositions");

    const [comp] = await nav.getChildren();
    const [section] = await nav.getChildren(comp);
    // vscode.TreeItemCollapsibleState.None === 0 in the mock enum
    assert.strictEqual((section as CompositionSectionNode).collapsibleState, 0);
  });

  it("a failing composition list yields an EmptyNode, not a thrown error", async () => {
    const cli = new FakeCli({});
    const nav = new NavigatorTreeDataProvider(cli as never, fakeRepoProvider(REPO_PATH) as never);
    nav.setMode("compositions");

    const roots = await nav.getChildren();
    assert.strictEqual(roots.length, 1);
    assert.ok(roots[0] instanceof EmptyNode);
  });
});

// ---- Tree mode (srs-vscode#172): drill down the repository's arranged tree ----

import { TreeLevelNode, buildOutline, DEFAULT_NAVIGATOR_MODE } from "../../src/tree/NavigatorTreeDataProvider";

/** A fake CLI answering by the full argument list, so each container gets its own answer. */
class ArgsCli {
  calls: string[] = [];
  constructor(private readonly responses: Record<string, unknown>) {}
  async runOk<T>(_repoPath: string, args: string[]): Promise<T> {
    const key = args.join(" ");
    this.calls.push(key);
    if (key in this.responses) return this.responses[key] as T;
    throw new Error(`unexpected CLI call: ${key}`);
  }
}

const member = (instanceId: string, displayLabel: string, typeName: string, sectionContainerId?: string) => ({
  instanceId, tier: 2, displayLabel, isVisibleByDefault: true, sectionContainerId,
  record: { instanceId, typeId: "t", typeVersion: 1, typeNamespace: "ex", typeName, fieldValues: {} },
});

// root -> Areas (section, container c-areas) -> Front door (area, container c-door)
//   -> Security (element, container c-sec) + an idea; c-door's anchor is Front door.
const TREE = {
  "repo navigation --depth 0": {
    navigation: {
      rootContainerId: "c-root",
      identity: { instanceId: "purpose", typeName: "purpose", displayLabel: "The Party Utility" },
      sections: [
        { instanceId: "s-areas", typeName: "section", displayLabel: "Areas", sectionContainerId: "c-areas" },
        { instanceId: "s-crew", typeName: "section", displayLabel: "Crew", sectionContainerId: "c-crew" },
      ],
    },
  },
  "container members list c-areas": {
    containerId: "c-areas",
    members: [{ instanceId: "s-areas" }, { instanceId: "door", depth: 1 }],
  },
  "container resolve-view c-areas": {
    containerView: {
      root: member("s-areas", "Areas", "section", "c-areas"),
      // resolve-view folds in child levels' members too: the provider must not list them here
      members: [member("s-areas", "Areas", "section", "c-areas"), member("door", "Front door", "area", "c-door"),
                member("sec", "Security", "area", "c-sec"), member("idea-1", "Accept the cookies", "idea")],
    },
  },
  "container members list c-door": {
    containerId: "c-door",
    members: [{ instanceId: "door" }, { instanceId: "sec", depth: 1 }, { instanceId: "idea-1", depth: 1 }],
  },
  "container resolve-view c-door": {
    containerView: {
      root: member("door", "Front door", "area", "c-door"),
      members: [member("door", "Front door", "area", "c-door"), member("sec", "Security", "area", "c-sec"),
                member("idea-1", "Accept the cookies", "idea")],
    },
  },
};

describe("NavigatorTreeDataProvider — Tree mode", () => {
  it("opens in Tree mode by default", () => {
    const nav = new NavigatorTreeDataProvider(new ArgsCli({}) as never, fakeRepoProvider(REPO_PATH) as never);
    assert.strictEqual(DEFAULT_NAVIGATOR_MODE, "tree");
    assert.strictEqual(nav.mode, "tree");
  });

  it("roots are the root's identity, then its sections; only levels expand", async () => {
    const nav = new NavigatorTreeDataProvider(new ArgsCli(TREE) as never, fakeRepoProvider(REPO_PATH) as never);
    const roots = await nav.getChildren();
    assert.deepStrictEqual(roots.map((r) => r.label), ["The Party Utility", "Areas", "Crew"]);
    const [identity, areas] = roots as TreeLevelNode[];
    assert.strictEqual(identity.levelContainerId, undefined);
    assert.strictEqual(identity.collapsibleState, 0 /* None */);
    assert.strictEqual(areas.levelContainerId, "c-areas");
    assert.strictEqual(areas.collapsibleState, 1 /* Collapsed */);
  });

  it("a level lists its own arrangement, not the members resolve-view folds in, and drills down", async () => {
    const nav = new NavigatorTreeDataProvider(new ArgsCli(TREE) as never, fakeRepoProvider(REPO_PATH) as never);
    const areas = (await nav.getChildren())[1] as TreeLevelNode;
    const inAreas = (await nav.getChildren(areas)) as TreeLevelNode[];
    assert.deepStrictEqual(inAreas.map((n) => n.label), ["Front door"]);
    assert.strictEqual(inAreas[0].levelContainerId, "c-door");

    const inDoor = (await nav.getChildren(inAreas[0])) as TreeLevelNode[];
    assert.deepStrictEqual(inDoor.map((n) => n.label), ["Security", "Accept the cookies"]);
    assert.strictEqual(inDoor[0].levelContainerId, "c-sec");
    assert.strictEqual(inDoor[1].levelContainerId, undefined);
    assert.strictEqual(inDoor[1].description, "idea");
    // a leaf opens its record like any entity node
    assert.deepStrictEqual(inDoor[1].getArgs, ["record", "get", "idea-1"]);
  });

  it("nests a level's entries by depth (RFC-043) and leaves out the anchor", () => {
    const resolved = new Map([
      ["part-1", member("part-1", "1. Part one", "page")],
      ["f-1", member("f-1", "Finding A", "finding")],
      ["f-2", member("f-2", "Finding B", "finding")],
      ["part-2", member("part-2", "2. Part two", "page")],
    ]);
    const outline = buildOutline(
      [{ instanceId: "anchor" }, { instanceId: "part-1", depth: 1 }, { instanceId: "f-1", depth: 2 },
       { instanceId: "f-2", depth: 2 }, { instanceId: "part-2", depth: 1 }],
      resolved, "anchor");
    assert.deepStrictEqual(outline.map((e) => e.member.displayLabel), ["1. Part one", "2. Part two"]);
    assert.deepStrictEqual(outline[0].children.map((e) => e.member.displayLabel), ["Finding A", "Finding B"]);
    assert.strictEqual(outline[1].children.length, 0);
  });

  it("an outline parent expands into the entries nested beneath it", async () => {
    const cli = new ArgsCli({
      "repo navigation --depth 0": { navigation: { rootContainerId: "c-root", sections: [
        { instanceId: "thread", typeName: "page", displayLabel: "Thread", sectionContainerId: "c-thread" }] } },
      "container members list c-thread": { containerId: "c-thread", members: [
        { instanceId: "thread" }, { instanceId: "part-1", depth: 1 }, { instanceId: "f-1", depth: 2 }] },
      "container resolve-view c-thread": { containerView: { root: member("thread", "Thread", "page", "c-thread"),
        members: [member("thread", "Thread", "page", "c-thread"), member("part-1", "1. Part one", "page"),
                  member("f-1", "Finding A", "finding")] } },
    });
    const nav = new NavigatorTreeDataProvider(cli as never, fakeRepoProvider(REPO_PATH) as never);
    const thread = (await nav.getChildren())[0] as TreeLevelNode;
    const parts = (await nav.getChildren(thread)) as TreeLevelNode[];
    assert.deepStrictEqual(parts.map((n) => n.label), ["1. Part one"]);
    assert.strictEqual(parts[0].collapsibleState, 1 /* Collapsed */);
    const findings = (await nav.getChildren(parts[0])) as TreeLevelNode[];
    assert.deepStrictEqual(findings.map((n) => n.label), ["Finding A"]);
    assert.strictEqual(cli.calls.filter((c) => c.startsWith("container members list")).length, 1,
      "outline children come from the level already loaded, not another CLI call");
  });

  it("a level already open above is not opened again inside itself", async () => {
    const cli = new ArgsCli({
      "repo navigation --depth 0": { navigation: { rootContainerId: "c-root", sections: [
        { instanceId: "a", typeName: "page", displayLabel: "A", sectionContainerId: "c-a" }] } },
      // c-a lists the anchor of c-a again as a member: a loop
      "container members list c-a": { containerId: "c-a", members: [{ instanceId: "a" }, { instanceId: "a2", depth: 1 }] },
      "container resolve-view c-a": { containerView: { root: member("a", "A", "page", "c-a"),
        members: [member("a", "A", "page", "c-a"), member("a2", "A again", "page", "c-a")] } },
    });
    const nav = new NavigatorTreeDataProvider(cli as never, fakeRepoProvider(REPO_PATH) as never);
    const a = (await nav.getChildren())[0] as TreeLevelNode;
    const inside = (await nav.getChildren(a)) as TreeLevelNode[];
    assert.strictEqual(inside[0].label, "A again");
    assert.strictEqual(inside[0].levelContainerId, undefined);
    assert.strictEqual(inside[0].collapsibleState, 0 /* None */);
  });

  it("reports a navigation failure instead of throwing", async () => {
    const nav = new NavigatorTreeDataProvider(new ArgsCli({}) as never, fakeRepoProvider(REPO_PATH) as never);
    const roots = await nav.getChildren();
    assert.strictEqual(roots.length, 1);
    assert.ok(roots[0] instanceof EmptyNode);
  });
});
