import * as vscode from "vscode";
import { CliClient } from "../cli/CliClient";
import { RepositoryProvider } from "../repository/RepositoryProvider";
import { EntityNode } from "./SrsTreeDataProvider";
import { buildLabelMap } from "../cli/labelMap";
import { normalizeRelationList } from "../cli/relations";
import type {
  RelationListPayload,
  RecordListPayload,
  ContainerListPayload,
  CompositionListPayload,
  ContainerResolveViewPayload,
  ContainerResolvedMember,
  ContainerMembersListPayload,
  RepoNavigationPayload,
  EntityKind,
} from "../cli/types";

// ---- Mode ----

export type NavigatorMode = "tree" | "relations" | "compositions" | "containers";

/** The mode the Navigator opens in: the repository's own tree (srs-vscode#172). */
export const DEFAULT_NAVIGATOR_MODE: NavigatorMode = "tree";

// ---- Node types ----

/** Root placeholder shown when no repo is active */
export class EmptyNode extends vscode.TreeItem {
  constructor(message: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "srsNavEmpty";
  }
}


/** Groups peers under a relation type label, e.g. "precedes (3)" */
export class RelationTypeGroupNode extends vscode.TreeItem {
  constructor(
    public readonly relationType: string,
    public readonly peerIds: Array<{ id: string; kind: EntityKind; label: string }>,
    public readonly direction: "outgoing" | "incoming",
  ) {
    const arrow = direction === "outgoing" ? "→" : "←";
    super(
      `${arrow} ${relationType} (${peerIds.length})`,
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    this.contextValue = "srsNavRelGroup";
    this.tooltip = `${direction} ${relationType} relations`;
  }
}

/** Top-level entity node in relations mode — expandable to show its relation groups */
export class RelationRootNode extends EntityNode {
  constructor(
    entityId: string,
    entityKind: EntityKind,
    label: string,
    getArgs: string[],
  ) {
    super(entityId, entityKind, label, getArgs);
    this.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
    // command is set by EntityNode; keep it so single-click opens the entity
  }
}

// A Composition section's `source` discriminant (RFC-036/f7c9bfec collapsed away the
// old `semanticObjectType` field). Real shapes seen live (muSrs): container-subset
// `{type, containerId}`, discovery-query `{type, query: {typeNamespace, typeName, ...}}`,
// and a multi-container variant `{type, containerIds, containerScope, query}`. `query`'s
// full filter-axis shape (ext:discovery's DiscoveryQuery) isn't modeled beyond the two
// keys the record-list drill-down needs.
export interface CompositionSectionSource {
  type: string;
  containerId?: string;
  containerIds?: string[];
  query?: { typeNamespace?: string; typeName?: string };
}

export interface CompositionSection {
  sectionId: string;
  title?: string;
  source?: CompositionSectionSource;
}

function isSectionExpandable(source: CompositionSectionSource | undefined): boolean {
  return !!(
    source?.containerId ||
    (source?.containerIds && source.containerIds.length > 0) ||
    (source?.query?.typeNamespace && source?.query?.typeName)
  );
}

/** A composition root node */
export class CompositionNode extends vscode.TreeItem {
  constructor(
    public readonly compositionId: string,
    label: string,
    public readonly sections: CompositionSection[],
  ) {
    super(label, vscode.TreeItemCollapsibleState.Collapsed);
    this.contextValue = "srsNavComposition";
    this.tooltip = compositionId;
  }
}

/** A section within a composition */
export class CompositionSectionNode extends vscode.TreeItem {
  constructor(
    public readonly sectionId: string,
    label: string,
    public readonly source: CompositionSectionSource | undefined,
  ) {
    super(
      label,
      isSectionExpandable(source)
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    this.contextValue = "srsNavSection";
    this.tooltip = source ? `Source: ${source.type}` : sectionId;
  }
}

/** A container root node */
export class ContainerRootNode extends vscode.TreeItem {
  constructor(
    public readonly containerId: string,
    label: string,
    public readonly containerType: string | undefined,
  ) {
    super(label, vscode.TreeItemCollapsibleState.Collapsed);
    this.contextValue = "srsNavContainer";
    this.description = containerType;
    this.tooltip = containerId;
  }
}

/**
 * A node of the repository's arranged tree (Tree mode, srs-vscode#172). It opens its
 * record or note like any entity node; it expands into the level it anchors (its own
 * container), and into the entries nested beneath it in its parent's outline.
 */
export class TreeLevelNode extends EntityNode {
  constructor(
    entityId: string,
    entityKind: EntityKind,
    label: string,
    description: string | undefined,
    /** The container this node opens into, if it anchors one not already open above it. */
    public readonly levelContainerId: string | undefined,
    /** Entries nested beneath this one in the parent level's arrangement. */
    public readonly outlineChildren: OutlineEntry[],
    /** Containers open on the path from the root, so a level never opens inside itself. */
    public readonly openPath: ReadonlySet<string>,
  ) {
    super(entityId, entityKind, label, [entityKind === "note" ? "note" : "record", "get", entityId], description);
    if (levelContainerId || outlineChildren.length > 0) {
      this.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
    }
    if (levelContainerId) this.tooltip = `${entityKind}: ${entityId}\nopens container ${levelContainerId}`;
  }
}

/** One entry of a level's arrangement, with the entries nested beneath it. */
export interface OutlineEntry {
  member: ContainerResolvedMember;
  children: OutlineEntry[];
}

/**
 * Nest a container's arrangement by depth (RFC-043: an entry's parent is the nearest
 * preceding entry with a smaller depth), leaving out the level's own anchor.
 */
export function buildOutline(
  entries: Array<{ instanceId: string; depth?: number }>,
  resolved: Map<string, ContainerResolvedMember>,
  anchorId: string | undefined,
): OutlineEntry[] {
  const top: OutlineEntry[] = [];
  const stack: Array<{ depth: number; entry: OutlineEntry }> = [];
  for (const e of entries) {
    if (e.instanceId === anchorId) continue;
    const depth = e.depth ?? 0;
    const member = resolved.get(e.instanceId) ??
      { instanceId: e.instanceId, tier: 2, displayLabel: e.instanceId.slice(0, 8), isVisibleByDefault: true };
    const entry: OutlineEntry = { member, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
    if (stack.length > 0) stack[stack.length - 1].entry.children.push(entry);
    else top.push(entry);
    stack.push({ depth, entry });
  }
  return top;
}

export type NavigatorNode =
  | EmptyNode
  | TreeLevelNode
  | EntityNode
  | RelationTypeGroupNode
  | RelationRootNode
  | CompositionNode
  | CompositionSectionNode
  | ContainerRootNode;

// ---- Provider ----

export class NavigatorTreeDataProvider
  implements vscode.TreeDataProvider<NavigatorNode>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<NavigatorNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private _mode: NavigatorMode = DEFAULT_NAVIGATOR_MODE;

  // Cached per-refresh data (cleared on refresh)
  private _relations: RelationListPayload["relations"] | undefined;
  private _labelMap: Map<string, { label: string; kind: EntityKind }> | undefined;

  private readonly _disposables: vscode.Disposable[] = [];

  constructor(
    private readonly cli: CliClient,
    private readonly repoProvider: RepositoryProvider,
  ) {
    this._disposables.push(
      repoProvider.onDidChangeActive(() => this.refresh()),
    );
  }

  get mode(): NavigatorMode { return this._mode; }

  setMode(mode: NavigatorMode): void {
    this._mode = mode;
    this.refresh();
  }

  refresh(): void {
    this._relations = undefined;
    this._labelMap = undefined;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: NavigatorNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: NavigatorNode): Promise<NavigatorNode[]> {
    const repo = this.repoProvider.active;
    if (!repo) return [new EmptyNode("No active SRS repository")];

    if (!element) {
      return this._getRoots(repo.rootPath);
    }

    if (element instanceof TreeLevelNode) {
      return this._getTreeChildren(element, repo.rootPath);
    }

    if (element instanceof RelationRootNode) {
      return this._getRelationGroups(element.entityId, repo.rootPath);
    }

    if (element instanceof RelationTypeGroupNode) {
      return element.peerIds.map(
        (p) => new EntityNode(
          p.id,
          p.kind,
          p.label,
          [p.kind === "record" ? "record" : "note", "get", p.id],
        ),
      );
    }

    if (element instanceof CompositionNode) {
      return element.sections.map(
        (s) => new CompositionSectionNode(s.sectionId, s.title ?? s.sectionId, s.source),
      );
    }

    if (element instanceof CompositionSectionNode) {
      return this._getSectionRecords(element.source, repo.rootPath);
    }

    if (element instanceof ContainerRootNode) {
      return this._getContainerMembers(element.containerId, repo.rootPath);
    }

    return [];
  }

  // ---- Root loaders ----

  private async _getRoots(repoPath: string): Promise<NavigatorNode[]> {
    switch (this._mode) {
      case "tree":         return this._getTreeRoots(repoPath);
      case "relations":    return this._getRelationRoots(repoPath);
      case "compositions": return this._getCompositionRoots(repoPath);
      case "containers":   return this._getContainerRoots(repoPath);
    }
  }

  /** Tree mode roots: the root's identity, then its sections (srs repo navigation). */
  private async _getTreeRoots(repoPath: string): Promise<NavigatorNode[]> {
    try {
      const { navigation } = await this.cli.runOk<RepoNavigationPayload>(repoPath, [
        "repo", "navigation", "--depth", "0",
      ]);
      const path = new Set<string>([navigation.rootContainerId]);
      const nodes: NavigatorNode[] = [];
      if (navigation.identity) nodes.push(navNode(navigation.identity, path));
      for (const s of navigation.sections) nodes.push(navNode(s, path));
      if (nodes.length === 0) return [new EmptyNode("This repository's root holds nothing yet")];
      return nodes;
    } catch {
      return [new EmptyNode("Failed to load the repository's navigation")];
    }
  }

  /** A level's own arrangement, then whatever is nested beneath the node in its parent's outline. */
  private async _getTreeChildren(node: TreeLevelNode, repoPath: string): Promise<NavigatorNode[]> {
    const nodes: NavigatorNode[] = [];
    let path = node.openPath;
    if (node.levelContainerId) {
      const cid = node.levelContainerId;
      path = new Set([...node.openPath, cid]);
      try {
        const [list, view] = await Promise.all([
          this.cli.runOk<ContainerMembersListPayload>(repoPath, ["container", "members", "list", cid]),
          this.cli.runOk<ContainerResolveViewPayload>(repoPath, ["container", "resolve-view", cid]),
        ]);
        // resolve-view also folds in child levels' members; it is used only for labels
        // and which members open levels of their own. The shape comes from members list.
        const resolved = new Map(view.containerView.members.map((m) => [m.instanceId, m] as const));
        const anchor = view.containerView.root?.instanceId ?? node.entityId;
        for (const e of buildOutline(list.members, resolved, anchor)) nodes.push(outlineNode(e, path));
      } catch {
        nodes.push(new EmptyNode("Failed to load this level"));
      }
    }
    for (const e of node.outlineChildren) nodes.push(outlineNode(e, path));
    if (nodes.length === 0) return [new EmptyNode("Nothing filed here yet")];
    return nodes;
  }

  private async _getRelationRoots(repoPath: string): Promise<NavigatorNode[]> {
    const [relations, labelMap] = await this._ensureRelationData(repoPath);
    if (relations.length === 0) return [new EmptyNode("No relations in this repository")];

    // Collect all source IDs (nodes with outgoing edges) — these are the roots
    const rootIds = new Set(relations.map((r) => r.sourceInstanceId));

    return Array.from(rootIds).map((id) => {
      const info = labelMap.get(id);
      return new RelationRootNode(
        id,
        info?.kind ?? "record",
        info?.label ?? id.slice(0, 8),
        [(info?.kind ?? "record") === "note" ? "note" : "record", "get", id],
      );
    });
  }

  private async _getCompositionRoots(repoPath: string): Promise<NavigatorNode[]> {
    try {
      const payload = await this.cli.runOk<CompositionListPayload>(repoPath, ["composition", "list"]);
      if (payload.compositions.length === 0) return [new EmptyNode("No compositions in this repository")];

      // Fetch each composition's sections
      const nodes = await Promise.all(
        payload.compositions.map(async (c) => {
          const sections = await this._fetchCompositionSections(c.id, repoPath);
          return new CompositionNode(c.id, `${c.namespace}/${c.name}`, sections);
        }),
      );
      return nodes;
    } catch {
      return [new EmptyNode("Failed to load compositions")];
    }
  }

  private async _fetchCompositionSections(
    compositionId: string,
    repoPath: string,
  ): Promise<CompositionSection[]> {
    try {
      const payload = await this.cli.runOk<{
        composition: { sections: CompositionSection[] };
      }>(repoPath, ["composition", "get", compositionId]);
      return payload.composition.sections;
    } catch {
      return [];
    }
  }

  private async _getContainerRoots(repoPath: string): Promise<NavigatorNode[]> {
    try {
      const payload = await this.cli.runOk<ContainerListPayload>(repoPath, ["container", "list"]);
      if (payload.containers.length === 0) return [new EmptyNode("No containers in this repository")];
      return payload.containers.map(
        (c) => new ContainerRootNode(c.containerId, c.title, c.containerType),
      );
    } catch {
      return [new EmptyNode("Failed to load containers")];
    }
  }

  // ---- Child loaders ----

  private async _getRelationGroups(
    entityId: string,
    repoPath: string,
  ): Promise<NavigatorNode[]> {
    const [relations, labelMap] = await this._ensureRelationData(repoPath);

    // Group outgoing then incoming by relationType
    const outgoing = new Map<string, Array<{ id: string; kind: EntityKind; label: string }>>();
    const incoming = new Map<string, Array<{ id: string; kind: EntityKind; label: string }>>();

    for (const r of relations) {
      if (r.sourceInstanceId === entityId) {
        const info = labelMap.get(r.targetInstanceId);
        const entry = { id: r.targetInstanceId, kind: (info?.kind ?? "record") as EntityKind, label: info?.label ?? r.targetInstanceId.slice(0, 8) };
        const list = outgoing.get(r.relationType) ?? [];
        list.push(entry);
        outgoing.set(r.relationType, list);
      }
      if (r.targetInstanceId === entityId) {
        const info = labelMap.get(r.sourceInstanceId);
        const entry = { id: r.sourceInstanceId, kind: (info?.kind ?? "record") as EntityKind, label: info?.label ?? r.sourceInstanceId.slice(0, 8) };
        const list = incoming.get(r.relationType) ?? [];
        list.push(entry);
        incoming.set(r.relationType, list);
      }
    }

    const nodes: NavigatorNode[] = [];
    for (const [type, peers] of outgoing) {
      nodes.push(new RelationTypeGroupNode(type, peers, "outgoing"));
    }
    for (const [type, peers] of incoming) {
      nodes.push(new RelationTypeGroupNode(type, peers, "incoming"));
    }

    if (nodes.length === 0) return [new EmptyNode("No relations")];
    return nodes;
  }

  private async _getSectionRecords(
    source: CompositionSectionSource | undefined,
    repoPath: string,
  ): Promise<NavigatorNode[]> {
    if (!isSectionExpandable(source)) return [new EmptyNode("No source binding for this section")];
    try {
      // container-subset (single or first of a multi-container set): resolve
      // members via container resolve-view — already used by the container
      // preview, and it carries displayLabel directly (no separate label-map
      // round trip needed).
      const containerId = source!.containerId ?? source!.containerIds?.[0];
      if (containerId) {
        const payload = await this.cli.runOk<ContainerResolveViewPayload>(repoPath, [
          "container", "resolve-view", containerId,
        ]);
        const members = payload.containerView.members;
        if (members.length === 0) return [new EmptyNode("No members")];
        return members.map((m) => {
          const kind: EntityKind = m.tier === 0 ? "note" : "record";
          return new EntityNode(m.instanceId, kind, m.displayLabel, [kind, "get", m.instanceId]);
        });
      }

      // discovery-query: `record list --type` wants namespace/name, not a UUID
      // (was passing a UUID here before the rename too — a second, independent
      // bug on top of the payload-key mismatch).
      const q = source!.query;
      if (q?.typeNamespace && q?.typeName) {
        const payload = await this.cli.runOk<RecordListPayload>(repoPath, [
          "record", "list", "--type", `${q.typeNamespace}/${q.typeName}`,
        ]);
        if (payload.records.length === 0) return [new EmptyNode("No records")];
        return payload.records.map(
          (r) => new EntityNode(
            r.instanceId,
            "record",
            r.displayLabel,
            ["record", "get", r.instanceId],
          ),
        );
      }

      return [new EmptyNode("Unsupported section source shape")];
    } catch {
      return [new EmptyNode("Failed to load records for this section")];
    }
  }

  private async _getContainerMembers(
    containerId: string,
    repoPath: string,
  ): Promise<NavigatorNode[]> {
    try {
      // container resolve-view (RFC-020, ADR-023) instead of `container members
      // list`, which returns bare memberInstanceIds — resolve-view already
      // carries displayLabel, so no separate label-map lookup is needed here.
      const payload = await this.cli.runOk<ContainerResolveViewPayload>(repoPath, [
        "container", "resolve-view", containerId,
      ]);
      const members = payload.containerView.members;
      if (members.length === 0) return [new EmptyNode("No members")];
      return members.map((m) => {
        const kind: EntityKind = m.tier === 0 ? "note" : "record";
        return new EntityNode(m.instanceId, kind, m.displayLabel, [kind, "get", m.instanceId]);
      });
    } catch {
      return [new EmptyNode("Failed to load members")];
    }
  }

  // ---- Shared data helpers ----

  private async _ensureRelationData(
    repoPath: string,
  ): Promise<[RelationListPayload["relations"], Map<string, { label: string; kind: EntityKind }>]> {
    if (!this._relations) {
      const payload = normalizeRelationList(
        await this.cli.runOk<RelationListPayload>(repoPath, ["relation", "list"]),
      );
      this._relations = payload.relations;
    }
    const labelMap = await this._ensureLabelMap(repoPath);
    return [this._relations, labelMap];
  }

  private async _ensureLabelMap(
    repoPath: string,
  ): Promise<Map<string, { label: string; kind: EntityKind }>> {
    if (this._labelMap) return this._labelMap;
    this._labelMap = await buildLabelMap(this.cli, repoPath);
    return this._labelMap;
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    this._disposables.forEach((d) => d.dispose());
  }
}

// ---- Tree mode node builders ----

function navNode(n: { instanceId: string; displayLabel: string; typeName?: string; sectionContainerId?: string }, path: ReadonlySet<string>): TreeLevelNode {
  const level = n.sectionContainerId && !path.has(n.sectionContainerId) ? n.sectionContainerId : undefined;
  // A navigation node with no type is a note.
  const kind: EntityKind = n.typeName ? "record" : "note";
  return new TreeLevelNode(n.instanceId, kind, n.displayLabel, n.typeName || undefined, level, [], path);
}

function outlineNode(e: OutlineEntry, path: ReadonlySet<string>): TreeLevelNode {
  const m = e.member;
  const level = m.sectionContainerId && !path.has(m.sectionContainerId) ? m.sectionContainerId : undefined;
  const kind: EntityKind = m.tier === 0 ? "note" : "record";
  return new TreeLevelNode(m.instanceId, kind, m.displayLabel, m.record?.typeName, level, e.children, path);
}
