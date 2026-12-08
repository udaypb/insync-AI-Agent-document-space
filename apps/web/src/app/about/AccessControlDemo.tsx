"use client";

import React, { useState } from "react";

// ── Types ──────────────────────────────────────────────────────────────────

type Permission = "owner" | "admin" | "edit" | "propose" | "comment" | "read" | "none";
type ActorType = "human" | "agent";

interface Actor {
  id: string;
  name: string;
  type: ActorType;
  model?: string;
  avatar: string;
  color: string;
}

interface AccessEntry {
  actorId: string;
  permission: Permission;
  inherited?: boolean;   // true = flows from parent
  override?: boolean;    // true = explicitly set at this level
}

interface TreeNode {
  id: string;
  label: string;
  kind: "workspace" | "document" | "section" | "block";
  access: AccessEntry[];
  children?: TreeNode[];
}

// ── Static data ────────────────────────────────────────────────────────────

const ACTORS: Actor[] = [
  { id: "uday",    name: "Ashwin",       type: "human", avatar: "A", color: "#6366f1" },
  { id: "sarah",   name: "Sarah K.",     type: "human", avatar: "S", color: "#3b82f6" },
  { id: "bob",     name: "Bob T.",       type: "human", avatar: "B", color: "#10b981" },
  { id: "claude",  name: "claude-opus",  type: "agent", model: "Opus 4", avatar: "C", color: "#a855f7" },
  { id: "gpt4o",   name: "gpt-4o",       type: "agent", model: "GPT-4o", avatar: "G", color: "#f59e0b" },
  { id: "ibot",    name: "infra-bot",    type: "agent", model: "internal", avatar: "I", color: "#ef4444" },
];

const TREE: TreeNode = {
  id: "ws",
  label: "InSync Workspace",
  kind: "workspace",
  access: [
    { actorId: "uday",   permission: "owner" },
    { actorId: "sarah",  permission: "admin" },
    { actorId: "bob",    permission: "read" },
    { actorId: "claude", permission: "propose" },
    { actorId: "gpt4o",  permission: "read" },
    { actorId: "ibot",   permission: "none" },
  ],
  children: [
    {
      id: "doc-roadmap",
      label: "Product Roadmap",
      kind: "document",
      access: [
        { actorId: "uday",   permission: "owner",   inherited: true },
        { actorId: "sarah",  permission: "edit",    override: true },
        { actorId: "bob",    permission: "comment", override: true },
        { actorId: "claude", permission: "propose", inherited: true },
        { actorId: "gpt4o",  permission: "read",    inherited: true },
        { actorId: "ibot",   permission: "none",    inherited: true },
      ],
      children: [
        {
          id: "sec-q1",
          label: "Q1 Goals",
          kind: "section",
          access: [
            { actorId: "uday",   permission: "owner",   inherited: true },
            { actorId: "sarah",  permission: "edit",    inherited: true },
            { actorId: "bob",    permission: "comment", inherited: true },
            { actorId: "claude", permission: "propose", inherited: true },
            { actorId: "gpt4o",  permission: "read",    inherited: true },
            { actorId: "ibot",   permission: "none",    inherited: true },
          ],
        },
        {
          id: "sec-restricted",
          label: "Agent Lockdown",
          kind: "section",
          access: [
            { actorId: "uday",   permission: "owner",   inherited: true },
            { actorId: "sarah",  permission: "edit",    inherited: true },
            { actorId: "bob",    permission: "read",    override: true },
            { actorId: "claude", permission: "none",    override: true },
            { actorId: "gpt4o",  permission: "none",    override: true },
            { actorId: "ibot",   permission: "none",    inherited: true },
          ],
        },
      ],
    },
    {
      id: "doc-eng",
      label: "Engineering Specs",
      kind: "document",
      access: [
        { actorId: "uday",   permission: "owner",   inherited: true },
        { actorId: "sarah",  permission: "edit",    inherited: true },
        { actorId: "bob",    permission: "none",    override: true },
        { actorId: "claude", permission: "propose", inherited: true },
        { actorId: "gpt4o",  permission: "none",    override: true },
        { actorId: "ibot",   permission: "edit",    override: true },
      ],
      children: [
        {
          id: "sec-api",
          label: "API Contracts",
          kind: "section",
          access: [
            { actorId: "uday",   permission: "owner",   inherited: true },
            { actorId: "sarah",  permission: "edit",    inherited: true },
            { actorId: "bob",    permission: "none",    inherited: true },
            { actorId: "claude", permission: "propose", inherited: true },
            { actorId: "gpt4o",  permission: "propose", override: true },
            { actorId: "ibot",   permission: "read",    override: true },
          ],
        },
      ],
    },
    {
      id: "doc-changelog",
      label: "Public Changelog",
      kind: "document",
      access: [
        { actorId: "uday",   permission: "owner",   inherited: true },
        { actorId: "sarah",  permission: "edit",    override: true },
        { actorId: "bob",    permission: "read",    inherited: true },
        { actorId: "claude", permission: "propose", inherited: true },
        { actorId: "gpt4o",  permission: "read",    inherited: true },
        { actorId: "ibot",   permission: "none",    inherited: true },
      ],
    },
  ],
};

// ── Permission config ──────────────────────────────────────────────────────

const PERM_META: Record<Permission, { label: string; color: string; bg: string; rank: number }> = {
  owner:   { label: "Owner",   color: "#fbbf24", bg: "rgba(251,191,36,0.12)",  rank: 6 },
  admin:   { label: "Admin",   color: "#f97316", bg: "rgba(249,115,22,0.12)",  rank: 5 },
  edit:    { label: "Edit",    color: "#34d399", bg: "rgba(52,211,153,0.12)",  rank: 4 },
  propose: { label: "Propose", color: "#a78bfa", bg: "rgba(167,139,250,0.12)", rank: 3 },
  comment: { label: "Comment", color: "#60a5fa", bg: "rgba(96,165,250,0.12)",  rank: 2 },
  read:    { label: "Read",    color: "#94a3b8", bg: "rgba(148,163,184,0.1)",  rank: 1 },
  none:    { label: "None",    color: "#475569", bg: "rgba(71,85,105,0.08)",   rank: 0 },
};

const KIND_ICON: Record<TreeNode["kind"], string> = {
  workspace: "⬡",
  document:  "◻",
  section:   "▸",
  block:     "·",
};

// ── Sub-components ─────────────────────────────────────────────────────────

function PermBadge({ perm, inherited, override }: { perm: Permission; inherited?: boolean; override?: boolean }) {
  const m = PERM_META[perm];
  return (
    <span
      className="aclPermBadge"
      style={{ color: m.color, background: m.bg, borderColor: `${m.color}30` }}
      title={override ? "Overridden at this level" : inherited ? "Inherited from parent" : ""}
    >
      {m.label}
      {override && <span className="aclOverrideDot" title="Overridden">✎</span>}
      {inherited && !override && <span className="aclInheritedDot" title="Inherited">↓</span>}
    </span>
  );
}

function ActorAvatar({ actor, size = 28 }: { actor: Actor; size?: number }) {
  return (
    <div
      className={`aclAvatar ${actor.type}`}
      style={{
        width: size,
        height: size,
        fontSize: size * 0.36,
        background: actor.type === "agent"
          ? `linear-gradient(135deg, ${actor.color}cc, ${actor.color}55)`
          : actor.color,
        border: actor.type === "agent" ? `1.5px dashed ${actor.color}88` : "none",
      }}
      title={actor.name}
    >
      {actor.avatar}
    </div>
  );
}

function TreeNodeRow({
  node,
  depth,
  selectedId,
  onSelect,
  expandedIds,
  onToggle,
}: {
  node: TreeNode;
  depth: number;
  selectedId: string;
  onSelect: (id: string) => void;
  expandedIds: Set<string>;
  onToggle: (id: string) => void;
}) {
  const isSelected = selectedId === node.id;
  const isExpanded = expandedIds.has(node.id);
  const hasChildren = (node.children?.length ?? 0) > 0;

  return (
    <>
      <div
        className={`aclTreeRow ${isSelected ? "selected" : ""} depth-${depth}`}
        style={{ paddingLeft: 16 + depth * 20 }}
        onClick={() => onSelect(node.id)}
      >
        {hasChildren ? (
          <button
            className="aclExpandBtn"
            onClick={(e) => { e.stopPropagation(); onToggle(node.id); }}
            aria-label={isExpanded ? "Collapse" : "Expand"}
          >
            <span style={{ transform: isExpanded ? "rotate(90deg)" : "none", display: "inline-block", transition: "transform 0.2s" }}>▸</span>
          </button>
        ) : (
          <span className="aclExpandBtn inert" />
        )}

        <span className="aclKindIcon">{KIND_ICON[node.kind]}</span>
        <span className="aclNodeLabel">{node.label}</span>
        <span className="aclKindTag">{node.kind}</span>

        {/* Compact avatar stack showing who has access */}
        <div className="aclAvatarStack">
          {node.access
            .filter(a => a.permission !== "none")
            .slice(0, 5)
            .map(entry => {
              const actor = ACTORS.find(a => a.id === entry.actorId)!;
              return <ActorAvatar key={actor.id} actor={actor} size={22} />;
            })}
        </div>
      </div>

      {isExpanded && node.children?.map(child => (
        <TreeNodeRow
          key={child.id}
          node={child}
          depth={depth + 1}
          selectedId={selectedId}
          onSelect={onSelect}
          expandedIds={expandedIds}
          onToggle={onToggle}
        />
      ))}
    </>
  );
}

function findNode(tree: TreeNode, id: string): TreeNode | null {
  if (tree.id === id) return tree;
  for (const child of tree.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

// ── Main component ─────────────────────────────────────────────────────────

export function AccessControlDemo() {
  const [selectedId, setSelectedId] = useState("doc-roadmap");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set(["ws", "doc-roadmap", "doc-eng"]));
  const [filterType, setFilterType] = useState<"all" | "human" | "agent">("all");

  const selectedNode = findNode(TREE, selectedId)!;

  function toggleExpand(id: string) {
    setExpandedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  const filteredAccess = selectedNode.access.filter(entry => {
    const actor = ACTORS.find(a => a.id === entry.actorId)!;
    if (filterType === "human") return actor.type === "human";
    if (filterType === "agent") return actor.type === "agent";
    return true;
  });

  // Sort by permission rank descending
  const sortedAccess = [...filteredAccess].sort(
    (a, b) => PERM_META[b.permission].rank - PERM_META[a.permission].rank
  );

  return (
    <>
      <div className="aclMobileDemo" aria-label="Permission hierarchy summary">
        <div className="aclMobileFlow">
          <div className="aclMobileNode workspace">
            <span className="aclMobileKind">Workspace</span>
            <strong>InSync Workspace</strong>
            <span>Default rules start here.</span>
          </div>
          <div className="aclMobileConnector" />
          <div className="aclMobileNode document">
            <span className="aclMobileKind">Document</span>
            <strong>Product Roadmap</strong>
            <span>Humans and agents inherit scoped access.</span>
          </div>
          <div className="aclMobileConnector" />
          <div className="aclMobileNode locked">
            <span className="aclMobileKind">Locked section</span>
            <strong>Agent Lockdown</strong>
            <span>Agents can be blocked from sensitive sections.</span>
          </div>
        </div>

        <div className="aclMobileRules">
          <div className="aclMobileRule">
            <div className="aclMobileActor">
              <ActorAvatar actor={ACTORS[0]!} size={30} />
              <div>
                <strong>Ashwin</strong>
                <span>Human owner</span>
              </div>
            </div>
            <PermBadge perm="owner" />
          </div>
          <div className="aclMobileRule">
            <div className="aclMobileActor">
              <ActorAvatar actor={ACTORS[3]!} size={30} />
              <div>
                <strong>claude-opus</strong>
                <span>Agent collaborator</span>
              </div>
            </div>
            <PermBadge perm="propose" inherited />
          </div>
          <div className="aclMobileRule restricted">
            <div className="aclMobileActor">
              <ActorAvatar actor={ACTORS[4]!} size={30} />
              <div>
                <strong>gpt-4o</strong>
                <span>Restricted in this section</span>
              </div>
            </div>
            <PermBadge perm="none" override />
          </div>
        </div>
      </div>

      <div className="aclDemo">
        {/* Left: tree */}
        <div className="aclTree">
          <div className="aclTreeHeader">
            <span className="aclTreeTitle">Hierarchy</span>
            <span className="aclTreeHint">Click any node</span>
          </div>
          <div className="aclTreeBody">
            <TreeNodeRow
              node={TREE}
              depth={0}
              selectedId={selectedId}
              onSelect={setSelectedId}
              expandedIds={expandedIds}
              onToggle={toggleExpand}
            />
          </div>
        </div>

        {/* Right: permission detail */}
        <div className="aclDetail">
          <div className="aclDetailHeader">
            <div className="aclDetailTitle">
              <span className="aclDetailKindIcon">{KIND_ICON[selectedNode.kind]}</span>
              <span>{selectedNode.label}</span>
              <span className="aclKindTag">{selectedNode.kind}</span>
            </div>
            <div className="aclFilterRow">
              {(["all", "human", "agent"] as const).map(f => (
                <button
                  key={f}
                  className={`aclFilterBtn ${filterType === f ? "active" : ""}`}
                  onClick={() => setFilterType(f)}
                >
                  {f === "all" ? "All" : f === "human" ? "👤 Humans" : "🤖 Agents"}
                </button>
              ))}
            </div>
          </div>

          <div className="aclMatrix">
            {sortedAccess.map(entry => {
              const actor = ACTORS.find(a => a.id === entry.actorId)!;
              const meta = PERM_META[entry.permission];
              return (
                <div
                  key={entry.actorId}
                  className={`aclMatrixRow ${entry.permission === "none" ? "dimmed" : ""}`}
                  style={{ "--row-accent": meta.color } as React.CSSProperties}
                >
                  <div className="aclActorCell">
                    <ActorAvatar actor={actor} size={32} />
                    <div className="aclActorInfo">
                      <span className="aclActorName">{actor.name}</span>
                      <span className={`aclActorType ${actor.type}`}>
                        {actor.type === "agent" ? `🤖 ${actor.model}` : "👤 Human"}
                      </span>
                    </div>
                  </div>

                  {/* Permission bar */}
                  <div className="aclPermBar">
                    {(["read", "comment", "propose", "edit", "admin", "owner"] as Permission[]).map(p => {
                      const isActive = PERM_META[entry.permission].rank >= PERM_META[p].rank && entry.permission !== "none";
                      return (
                        <div
                          key={p}
                          className={`aclPermSegment ${isActive ? "active" : ""}`}
                          style={isActive ? { background: meta.color, boxShadow: `0 0 6px ${meta.color}66` } : {}}
                          title={PERM_META[p].label}
                        />
                      );
                    })}
                  </div>

                  <PermBadge perm={entry.permission} inherited={!!entry.inherited} override={!!entry.override} />
                </div>
              );
            })}
          </div>

          {/* Legend */}
          <div className="aclLegend">
            <span className="aclLegendItem"><span className="aclLegendDot override">✎</span> Overridden at this level</span>
            <span className="aclLegendItem"><span className="aclLegendDot inherited">↓</span> Inherited from parent</span>
          </div>
        </div>
      </div>
    </>
  );
}
