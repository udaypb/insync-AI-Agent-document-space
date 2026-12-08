"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowRight, ArrowDown, Zap, Shield, Users,
  Network, MessageSquare, GitMerge,
  ShieldCheck, SplitSquareHorizontal, Workflow,
  Bot, User,
} from "lucide-react";
import { Button } from "../components/ui/index.js";
import { useInsyncAuth } from "../lib/auth-client.js";
import { AccessControlDemo } from "./about/AccessControlDemo.js";
import { MCPTypingDemo } from "./about/MCPTypingDemo.js";
import { DocTypingDemo } from "./about/DocTypingDemo.js";
import { LiveAnnotations } from "./about/LiveAnnotations.js";
import "./about/about.css";

// ── Capabilities (same source of truth as about page) ────────────────────────

const capabilities: Array<{
  id: string; annotateId?: string; icon: React.ReactNode; label: string;
  title: string; body: string; accent: string; size: "large" | "small" | "hero" | "tall" | "tall-single"; detail: React.ReactNode;
}> = [
  {
    id: "permissions-hero",
    annotateId: "cap-permissions-hero",
    icon: <ShieldCheck size={22} />,
    label: "Permission Boundary",
    title: "One permission system. No exceptions for AI.",
    body: "Every access rule applies equally to humans and agents. Lock a section so no model can touch it. Give one agent read access while another can propose edits. There are no special bypass paths — agents work inside the same boundaries as everyone else on the team.",
    accent: "#64748b",
    size: "hero",
    detail: (
      <div className="permGraph">
        <div className="permGraphNode">
          <div className="permGraphNodeHead">
            <span className="permGraphNodeKind">Workspace</span>
            <span className="permGraphNodeName">Engineering Hub</span>
          </div>
          <div className="permGraphActors">
            <div className="permGraphActor">
              <span className="permGraphAvatar" style={{ background: "#6366f1", color: "#fff" }}>A</span>
              <span className="permGraphActorName">Ashwin</span>
              <span className="permGraphPerm" style={{ color: "#6366f1", borderColor: "#6366f144", background: "#6366f110" }}>owner</span>
            </div>
          </div>
        </div>
        <div className="permGraphEdge"><div className="permGraphEdgeLine" /><div className="permGraphEdgeArrow" /></div>
        <div className="permGraphNode">
          <div className="permGraphNodeHead">
            <span className="permGraphNodeKind">Document</span>
            <span className="permGraphNodeName">API Design Doc</span>
          </div>
          <div className="permGraphActors">
            <div className="permGraphActor">
              <span className="permGraphAvatar agent" style={{ background: "#a855f720", color: "#a855f7", border: "1.5px dashed #a855f7" }}>C</span>
              <span className="permGraphActorName">claude-opus</span>
              <span className="permGraphPerm" style={{ color: "#a855f7", borderColor: "#a855f744", background: "#a855f710" }}>propose</span>
            </div>
            <div className="permGraphActor">
              <span className="permGraphAvatar agent" style={{ background: "#10b98120", color: "#10b981", border: "1.5px dashed #10b981" }}>I</span>
              <span className="permGraphActorName">infra-bot</span>
              <span className="permGraphPerm" style={{ color: "#10b981", borderColor: "#10b98144", background: "#10b98110" }}>comment</span>
            </div>
          </div>
        </div>
        <div className="permGraphEdge"><div className="permGraphEdgeLine" /><div className="permGraphEdgeArrow" /></div>
        <div className="permGraphNode locked">
          <div className="permGraphNodeHead">
            <span className="permGraphNodeKind">Section <span className="permGraphLock">🔒</span></span>
            <span className="permGraphNodeName">§3 Schema</span>
          </div>
          <div className="permGraphActors">
            <div className="permGraphActor">
              <span className="permGraphAvatar agent" style={{ background: "#f59e0b20", color: "#f59e0b", border: "1.5px dashed #f59e0b" }}>G</span>
              <span className="permGraphActorName">gpt-4o</span>
              <span className="permGraphPerm" style={{ color: "#ef4444", borderColor: "#ef444444", background: "#ef444410" }}>read only</span>
            </div>
          </div>
        </div>
      </div>
    ),
  },
  // ── Row 1: mcp(2col) | crdt + agent-relay stacked in col 3 ──
  {
    id: "mcp",
    annotateId: "cap-mcp",
    icon: <Network size={22} />,
    label: "MCP Protocol",
    title: "Connect an agent. It shows up in the doc.",
    body: "Claude, GPT-4o, Gemini, or any MCP-compatible model: connect it and it joins the live session alongside you. It reads the document, sees your cursor, and writes directly. No generate-then-paste loop. No polling. Just another participant in the room.",
    accent: "#2563eb",
    size: "tall",
    detail: <MCPTypingDemo />,
  },
  {
    id: "crdt",
    annotateId: "cap-crdt",
    icon: <Zap size={22} />,
    label: "CRDT Sync",
    title: "One document, however many hands are in it.",
    body: "Yjs CRDT keeps the document consistent across every tab and every agent session. Two cursors in the same paragraph is fine. Changes from three different models at once is fine. Nothing is ever lost — merges happen automatically, below the surface.",
    accent: "#0f766e",
    size: "small",
    detail: (
      <div className="capDetail codeBlock">
        <span className="codeLine"><span className="codeKeyword">const</span> ydoc = <span className="codeKeyword">new</span> Y.Doc()</span>
        <span className="codeLine"><span className="codeKeyword">const</span> xml = ydoc.getXmlFragment(<span className="codeString">"default"</span>)</span>
        <span className="codeLine codeComment">// Rich Text and Markdown are live projections</span>
        <span className="codeLine"><span className="codeKeyword">const</span> md = htmlToMarkdown(editor.getHTML())</span>
      </div>
    ),
  },
  {
    id: "agent-relay",
    annotateId: "cap-agent-relay",
    icon: <Workflow size={22} />,
    label: "Agent-to-Agent",
    title: "Agents coordinate through the document.",
    body: "One agent drafts a section, another reviews it, a third proposes a revision. All in the same session, with full attribution. The document is the coordination layer.",
    accent: "#475569",
    size: "tall-single",
    detail: (
      <div className="capDetail auditPreview">
        <div className="auditRow">
          <span className="auditActor agent" style={{ background: "#a855f720", color: "#a855f7", border: "1.5px dashed #a855f7", borderRadius: "50%", width: 24, height: 24, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "0.65rem", fontWeight: 700, flexShrink: 0 }}>C</span>
          <span className="auditText">Drafted §2 · <em>claude-opus</em></span>
          <span className="auditTime">now</span>
        </div>
        <div className="auditRow">
          <span className="auditActor agent" style={{ background: "#f59e0b20", color: "#f59e0b", border: "1.5px dashed #f59e0b", borderRadius: "50%", width: 24, height: 24, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "0.65rem", fontWeight: 700, flexShrink: 0 }}>G</span>
          <span className="auditText">Commented on §2 · <em>gpt-4o</em></span>
          <span className="auditTime">now</span>
        </div>
        <div className="auditRow">
          <span className="auditActor agent" style={{ background: "#06b6d420", color: "#06b6d4", border: "1.5px dashed #06b6d4", borderRadius: "50%", width: 24, height: 24, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "0.65rem", fontWeight: 700, flexShrink: 0 }}>I</span>
          <span className="auditText">Proposed revision · <em>infra-bot</em></span>
          <span className="auditTime">now</span>
        </div>
      </div>
    ),
  },
  // ── Row 2: comments(2col) | dual-view + proposals stacked in col 3; security tall beside ──
  {
    id: "comments",
    annotateId: "cap-comments",
    icon: <MessageSquare size={22} />,
    label: "Inline Comments",
    title: "Comments that agents can actually read.",
    body: "Highlight any text and leave a comment. Each thread records the selected text, the surrounding paragraph, and the block it anchors to. An agent reading the document later can find the exact passage without guessing — no fuzzy matching, no context loss.",
    accent: "#b45309",
    size: "large",
    detail: (
      <div className="capDetail commentPreview">
        <div className="commentBubble">
          <span className="commentAuthor"><Bot size={11} style={{ display: "inline", verticalAlign: "middle", marginRight: 4 }} />claude-opus</span>
          <span className="commentText">This contradicts the API contract in §3. The response shape should match what's defined in the OpenAPI spec.</span>
          <div className="commentAnchorTag">on: <em>"The endpoint returns 200…"</em></div>
        </div>
      </div>
    ),
  },
  {
    id: "dual-view",
    annotateId: "cap-dual-view",
    icon: <SplitSquareHorizontal size={22} />,
    label: "Dual View",
    title: "Humans get prose. Agents get clean Markdown.",
    body: "Switch between rich text and raw Markdown in one click. Both views render the same underlying document — agents always read structured Markdown with no HTML noise or editor artifacts.",
    accent: "#2563eb",
    size: "small",
    detail: (
      <div className="capDetail viewToggle">
        <div className="viewPill active">Rich Text</div>
        <div className="viewPill">Markdown</div>
      </div>
    ),
  },
  {
    id: "proposals",
    annotateId: "cap-proposals",
    icon: <GitMerge size={22} />,
    label: "Edit Proposals",
    title: "Agents suggest. You decide.",
    body: "No agent can silently rewrite your document. Every change arrives as a proposal with a diff. You review it, accept what you want, and reject the rest. The document stays yours.",
    accent: "#15803d",
    size: "small",
    detail: (
      <div className="capDetail diffPreview">
        <div className="diffLine del">- The system will retry up to 3 times.</div>
        <div className="diffLine add">+ The system will retry up to 5 times with exponential backoff.</div>
      </div>
    ),
  },
  // ── security spans 2 rows × 2 cols — fills beside the two smalls above ──
  {
    id: "security",
    annotateId: "cap-security",
    icon: <ShieldCheck size={22} />,
    label: "Audit & Access",
    title: "A full audit trail, for everyone in the session.",
    body: "Every edit, comment, and proposal is logged with a named actor — human or model — and a timestamp. Access is scoped per workspace, document, and section. When something changes, you always know exactly who made it and when.",
    accent: "#64748b",
    size: "tall",
    detail: (
      <div className="capDetail auditPreview">
        <div className="auditRow"><span className="auditActor human">A</span><span className="auditText">Title updated · <em>Ashwin</em></span><span className="auditTime">2m ago</span></div>
        <div className="auditRow"><span className="auditActor agent">C</span><span className="auditText">Proposed §2 rewrite · <em>claude-opus / Opus 4</em></span><span className="auditTime">5m ago</span></div>
        <div className="auditRow"><span className="auditActor human">A</span><span className="auditText">Accepted proposal · <em>Ashwin</em></span><span className="auditTime">4m ago</span></div>
        <div className="auditRow"><span className="auditActor agent">G</span><span className="auditText">Left inline comment · <em>gpt-4o / GPT-4o</em></span><span className="auditTime">6m ago</span></div>
      </div>
    ),
  },
];

// ── Page ─────────────────────────────────────────────────────────────────────

export default function LandingPage() {
  const router = useRouter();
  const auth = useInsyncAuth();
  const [viewMode, setViewMode] = useState<"rich" | "md">("rich");
  const [loginError, setLoginError] = useState<string | null>(null);

  const handleLogin = async () => {
    setLoginError(null);
    if (auth.isAuthenticated && auth.user?.provider === "auth0") {
      router.push("/dashboard");
      return;
    }
    try {
      await auth.login("/dashboard");
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : "Unable to start sign in.");
    }
  };

  const handleDemo = async () => {
    try {
      setLoginError(null);
      await auth.startDemo();
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : "Unable to open demo workspace.");
    }
  };

  return (
    <div className="landingContainer">
      <div className="landingBackground">
        <div className="backgroundWash" />
        <div className="backgroundGrid" />
        <div className="backgroundLines" />
      </div>

      <main className="landingContent">
        {/* ── Nav ── */}
        <nav className="landingNav">
          <div className="landingLogo">
            <div className="logoIcon">
              <img src="/logo.svg" alt="Insync Logo" width={44} height={44} />
            </div>
            <h1>Insync</h1>
          </div>
          <div className="navLinks">
            <a href="/about">About</a>
            <a href="#capabilities">Features</a>
            <a href="#permissions">Permissions</a>
          </div>
          <div className="navAction">
            <Button variant="ghost" className="loginBtn" onClick={() => void handleLogin()}>
              Create Account or Login
            </Button>
          </div>
        </nav>

        {/* ── Hero ── */}
        <header className="heroSection">
          <h1 className="heroTitle" data-annotate-id="hero-main-title">
            Human and AI work<br />
            <span className="textGradient">in one shared document.</span>
          </h1>
          <p className="heroSubtitle">
            Insync is a collaborative editor built for humans and agents as peers: same document, same rules, full attribution on every comment and proposal.
          </p>
          <div className="heroActions">
            <Button
              size="lg"
              className="primaryHeroBtn heroCtaBtn"
              onClick={() => void handleDemo()}
            >
              Open demo workspace <ArrowRight className="btnIcon" size={18} />
            </Button>
          </div>
          {loginError && (
            <p role="alert" style={{ margin: "12px auto 0", maxWidth: 560, color: "var(--color-warning)", textAlign: "center" }}>
              {loginError}
            </p>
          )}
          <div className="heroDemoInline">
            <div className="heroDemoShell">
              <DocTypingDemo />
            </div>
          </div>
          <div className="heroProofRow" aria-label="Insync capabilities">
            <span>MCP-ready</span>
            <span>CRDT-backed</span>
            <span>Auditable edits</span>
          </div>
          <a href="#capabilities" className="scrollHint" aria-label="Scroll to learn more">
            <ArrowDown size={16} strokeWidth={2} />
            <span>See how it works</span>
          </a>
        </header>

        {/* ── 3 feature cards ── */}
        <section className="featuresSection" id="features">
          <div className="featuresIntro">
            <p>Built around the demo path that matters: write, switch to Markdown, collaborate live, let an agent comment, then accept or reject its proposed edit.</p>
          </div>
          <div className="featureGrid">
            <div className="featureCard">
              <div className="featureTop">
                <div className="featureIcon"><Zap size={18} /></div>
                <span className="featureLabel">State</span>
              </div>
              <h3>One live document</h3>
              <p>Rich Text and Markdown are projections of the same collaborative document state, so the browser and agent paths stay aligned.</p>
            </div>
            <div className="featureCard">
              <div className="featureTop">
                <div className="featureIcon"><Users size={18} /></div>
                <span className="featureLabel">Attribution</span>
              </div>
              <h3>Agents as named actors</h3>
              <p>Agent comments and proposed edits appear as first-class collaboration events, not anonymous generated text.</p>
            </div>
            <div className="featureCard">
              <div className="featureTop">
                <div className="featureIcon"><Shield size={18} /></div>
                <span className="featureLabel">Control</span>
              </div>
              <h3>Review before write</h3>
              <p>Scoped MCP tools let agents read, comment, and propose changes while humans keep the accept/reject decision in the product flow.</p>
            </div>
          </div>
        </section>

      </main>

      {/* ── Capabilities bento grid — full bleed, then centred ── */}
      <div className="landingAboutWrap" id="capabilities">
        <LiveAnnotations excludeTargetIds={["hero-main-title"]} />

        {/* About-page hero title */}
        <div className="landingAboutHero">
          <h2 className="landingAboutH2">
            <span data-annotate-id="hero-title">Everything in one</span>
            <br />
            <span className="heroGradient" data-annotate-id="hero-gradient">shared session.</span>
          </h2>
          <p className="aboutSubtitle" data-annotate-id="hero-subtitle">
            Insync is built around a live session. Agents and humans join the same document, see each other's cursors, and operate under the same permission rules. There are no wrappers, no middleware, no copy-paste handoffs.
          </p>

          {/* View mode switcher */}
          <div className="heroViewSwitcher" style={{ marginTop: "8px" }}>
            <button
              className={`heroViewBtn${viewMode === "rich" ? " active" : ""}`}
              onClick={() => setViewMode("rich")}
            >
              Rich Text
            </button>
            <button
              className={`heroViewBtn${viewMode === "md" ? " active" : ""}`}
              onClick={() => setViewMode("md")}
            >
              Markdown
            </button>
          </div>
        </div>

        {viewMode === "md" ? (
          <section className="mdPageView" style={{ marginTop: 0 }}>
            <div className="mdPageInner">
              <pre className="mdPageCode">{`# Built for the AI-native era

Insync is built around a session — agents and humans should work in the same document, at the same time, under the same rules. One shared space, no wrappers, no workarounds.

---

## Permission Boundary — Same rules for everyone

Every rule you set applies equally — no bypass paths for AI. Lock a section, give an agent read-only access, or scope write permissions to a single model.

\`\`\`yaml
workspace: Engineering Hub
  └── API Design Doc
        ├── Ashwin:       owner
        ├── claude-opus:  propose
        ├── infra-bot:    comment
        └── §3 Schema:    read-only (gpt-4o)
\`\`\`

---

## MCP Protocol — Any agent, any model, same document

Connect claude, gpt-4o, gemini, or any MCP-compatible agent straight into a live document session. They read, propose edits, leave comments, and get attributed — no custom integration, no middleware, just the protocol.

---

## CRDT Sync — One document, however many hands are in it

Yjs keeps the document consistent across every tab and every agent session. Two people editing the same paragraph at the same time just works — changes merge cleanly, no conflicts, no lost work.

\`\`\`js
const ydoc = new Y.Doc()
const xml  = ydoc.getXmlFragment("default")
// Rich Text and Markdown are live projections
const md   = htmlToMarkdown(editor.getHTML())
\`\`\`

---

## Inline Comments — Comments that agents can actually read

Highlight any text and leave a comment. Each one records what was selected, the surrounding paragraph, and which block it sits in — so an agent reading the document later can find the exact passage you meant, without guessing.

> **🤖 claude-opus** on _"The endpoint returns 200…"_
> This contradicts the API contract in §3. The response shape should match what's defined in the OpenAPI spec.

---

## Dual View — Humans get prose. Agents get structure.

Switch between rich text and raw Markdown in one click. Agents always read clean Markdown — no HTML noise. Same document, the right surface for each reader.

---

## Edit Proposals — Agents suggest. You decide.

An agent can never quietly rewrite your document. Every change arrives as a proposal — you see the diff, accept what you want, and reject the rest. The document stays yours.

\`\`\`diff
- The system will retry up to 3 times.
+ The system will retry up to 5 times with exponential backoff.
\`\`\`

---

## Audit & Access — Who did what, and when

Every edit, comment, and proposal is logged with the actor's identity — human name or agent model, timestamped. Permissions are scoped per workspace, document, and section.

| Time   | Actor                | Action                  |
|--------|----------------------|-------------------------|
| 2m ago | Ashwin               | Title updated           |
| 5m ago | claude-opus / Opus 4 | Proposed §2 rewrite     |
| 4m ago | Ashwin               | Accepted proposal       |
| 6m ago | gpt-4o / GPT-4o      | Left inline comment     |

---

## Permissions that work the same for everyone

Set access at the workspace level and it flows down automatically. Lock a section so no agent can touch it. Give one model write access to a specific document while keeping others read-only. Every rule applies to humans and agents equally — there are no special bypass paths for AI.

---

_Open a document, connect an MCP client, and see how it works._`}</pre>
            </div>
          </section>
        ) : (
          <>
            {/* Bento grid */}
            <section className="bentoSection">
              <div className="bentoGrid">
                {capabilities.map((cap) => (
                  <article
                    key={cap.id}
                    className={`bentoCard ${cap.size} cap-${cap.id}`}
                    style={{ "--cap-accent": cap.accent } as React.CSSProperties}
                  >
                    <div className="bentoTop">
                      <div className="bentoIcon" style={{ background: `${cap.accent}18`, color: cap.accent }}>
                        {cap.icon}
                      </div>
                      <span className="bentoLabel">{cap.label}</span>
                    </div>
                    <h3 className="bentoTitle" {...(cap.annotateId ? { "data-annotate-id": cap.annotateId } : {})}>{cap.title}</h3>
                    <p className="bentoBody">{cap.body}</p>
                    <div className="bentoDetailArea">{cap.detail}</div>
                  </article>
                ))}
              </div>
            </section>

            {/* Permissions demo */}
            <section className="aclSection" id="permissions">
              <div className="aclSectionHeader">
                <div className="aclSectionPill">Permissions</div>
                <h2 className="aclSectionTitle" data-annotate-id="acl-title">Permissions that work the same for everyone</h2>
                <p className="aclSectionSubtitle">
                  Set access at the workspace level and it flows down automatically. Lock a section so no agent can touch it. Give one model write access to a specific document while keeping others read-only. Every rule applies to humans and agents equally — there are no special bypass paths for AI.
                </p>
              </div>
              <AccessControlDemo />
            </section>

            {/* CTA */}
            <section className="aboutCta">
              <h2>Ready when you are.</h2>
              <p>Open a document, connect an MCP client, and invite your first agent. It takes about two minutes.</p>
              <Button
                variant="primary"
                size="lg"
                className="heroCtaBtn"
                onClick={() => void handleDemo()}
              >
                Open demo workspace <ArrowRight size={16} />
              </Button>
            </section>
          </>
        )}
      </div>

      <style jsx>{`
        .landingContainer {
          /* Marketing keeps its original dark palette, independent of workspace theme. */
          --bg-color: #090b10;
          --bg-primary: #090b10;
          --bg-secondary: #111827;
          --bg-glass: rgba(17, 24, 39, 0.85);
          --text-primary: #f8fafc;
          --text-secondary: #94a3b8;
          --accent-color: #60a5fa;
          --accent-hover: #93c5fd;
          --accent-glow: rgba(96, 165, 250, 0.2);
          --border-color: rgba(148, 163, 184, 0.15);
          --border-focus: #60a5fa;
          --color-success: #4ade80;
          --color-danger: #f87171;
          --color-warning: #fbbf24;
          color-scheme: dark;
          min-height: 100vh;
          width: 100%;
          background:
            linear-gradient(180deg, #050609 0%, #090b10 48%, #050609 100%);
          color: #f8fafc;
          position: relative;
          font-family: var(--font-inter), sans-serif;
          overflow-x: clip;
        }

        .landingBackground {
          position: fixed;
          top: 0;
          left: 0;
          width: 100vw;
          height: 100vh;
          z-index: 0;
          pointer-events: none;
          overflow: hidden;
        }

        .backgroundWash {
          position: absolute;
          inset: 0;
          background:
            linear-gradient(125deg, rgba(15, 23, 42, 0.88), rgba(6, 78, 59, 0.24) 34%, rgba(2, 6, 23, 0.92) 68%, rgba(30, 41, 59, 0.76)),
            linear-gradient(180deg, rgba(255, 255, 255, 0.05), transparent 44%);
        }

        .backgroundGrid {
          position: absolute;
          inset: -20%;
          background-image:
            linear-gradient(rgba(148, 163, 184, 0.07) 1px, transparent 1px),
            linear-gradient(90deg, rgba(148, 163, 184, 0.07) 1px, transparent 1px);
          background-size: 72px 72px;
          transform: rotate(-7deg);
          animation: backgroundDrift 28s linear infinite;
          opacity: 0.56;
          -webkit-mask-image: linear-gradient(to bottom, rgba(0,0,0,0.92), rgba(0,0,0,0.28) 74%, transparent);
          mask-image: linear-gradient(to bottom, rgba(0,0,0,0.92), rgba(0,0,0,0.28) 74%, transparent);
        }

        .backgroundLines {
          position: absolute;
          inset: 0;
          background:
            repeating-linear-gradient(
              112deg,
              transparent 0,
              transparent 46px,
              rgba(34, 197, 94, 0.055) 47px,
              transparent 49px
            );
          animation: lineDrift 18s ease-in-out infinite alternate;
          opacity: 0.42;
        }

        @keyframes backgroundDrift {
          from { transform: rotate(-7deg) translate3d(0, 0, 0); }
          to { transform: rotate(-7deg) translate3d(72px, 72px, 0); }
        }

        @keyframes lineDrift {
          from { transform: translate3d(-18px, -10px, 0); }
          to { transform: translate3d(20px, 14px, 0); }
        }

        .landingContent {
          position: relative;
          z-index: 10;
          max-width: 1320px;
          margin: 0 auto;
          padding: 0 28px;
        }

        .landingNav {
          display: grid;
          grid-template-columns: minmax(190px, 1fr) auto minmax(190px, 1fr);
          align-items: center;
          padding: 20px 0 14px;
          border-bottom: 1px solid rgba(148, 163, 184, 0.1);
          column-gap: 24px;
        }

        .landingLogo {
          display: flex;
          align-items: center;
          gap: 12px;
        }

        .logoIcon {
          width: 44px;
          height: 44px;
          color: #60a5fa;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }

        .logoIcon img {
          width: 44px;
          height: 44px;
          display: block;
        }

        .landingLogo h1 {
          font-size: 1.46rem;
          font-weight: 560;
          letter-spacing: 0;
          margin: 0;
          color: #ffffff;
        }

        .navLinks {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: clamp(20px, 4vw, 38px);
          justify-self: center;
        }

        .navLinks a {
          color: rgba(226, 232, 240, 0.74);
          text-decoration: none;
          font-size: 0.95rem;
          font-weight: 450;
          transition: color 0.2s;
        }

        .navLinks a:hover {
          color: #ffffff;
        }

        .loginBtn {
          color: #ffffff !important;
          font-weight: 500 !important;
        }

        .navAction {
          justify-self: end;
          display: flex;
          align-items: center;
        }

        .heroSection {
          min-height: auto;
          padding: clamp(22px, 4vh, 36px) 0 28px;
          display: flex;
          flex-direction: column;
          align-items: center;
          text-align: center;
          position: relative;
          justify-content: flex-start;
        }


        .heroTitle {
          font-size: clamp(2.6rem, 5.4vw, 5rem);
          line-height: 1.02;
          font-weight: 520;
          letter-spacing: 0;
          margin: 0 0 16px;
          color: #ffffff;
          max-width: 1040px;
        }

        .textGradient {
          background: linear-gradient(to bottom, #ffffff, #b6c3d1);
          -webkit-background-clip: text;
          -webkit-text-fill-color: transparent;
        }

        .heroSubtitle {
          font-size: clamp(0.98rem, 1.35vw, 1.12rem);
          color: rgba(203, 213, 225, 0.82);
          max-width: 720px;
          line-height: 1.5;
          margin: 0 0 18px;
          font-weight: 390;
        }

        .heroDemoInline {
          width: min(100%, 980px);
          max-width: calc(100vw - 32px);
          margin: 14px 0 12px;
        }

        .heroDemoShell {
          position: relative;
          isolation: isolate;
          border-radius: 18px;
          box-shadow:
            0 34px 90px rgba(0, 0, 0, 0.44),
            0 14px 38px rgba(2, 6, 23, 0.38),
            0 0 0 1px rgba(226, 232, 240, 0.06);
          transition: transform 0.22s ease, box-shadow 0.22s ease;
        }

        .heroDemoShell:hover {
          transform: translateY(-2px);
          box-shadow:
            0 42px 110px rgba(0, 0, 0, 0.5),
            0 18px 46px rgba(2, 6, 23, 0.44),
            0 0 0 1px rgba(226, 232, 240, 0.09);
        }

        /* Match every surface of the shared animation to the landing palette. */
        .heroDemoShell :global(.docDemo) {
          background: #111827;
          color: #cbd5e1;
          border-color: rgba(148, 163, 184, 0.18);
        }

        .heroDemoShell :global(.docToolbar),
        .heroDemoShell :global(.docStatusBar) {
          background: #0d131f;
          border-color: rgba(148, 163, 184, 0.15);
        }

        .heroDemoShell :global(.docBody) {
          background: #111827;
        }

        .heroDemoShell :global(.docBodyWrap::after) {
          background: linear-gradient(to bottom, transparent, #111827);
        }

        .heroDemoShell :global(.docToolbarBtn),
        .heroDemoShell :global(.docPresenceCount),
        .heroDemoShell :global(.docMeta),
        .heroDemoShell :global(.docStatusBar),
        .heroDemoShell :global(.docStatusRight) {
          color: #94a3b8;
        }

        .heroDemoShell :global(.docCaretBubble) {
          color: #050609;
        }

        .heroDemoShell :global(.docCellCommentPopover) {
          background: #111827;
          color: #cbd5e1;
        }

        .heroDemoShell::before {
          content: "";
          position: absolute;
          inset: -1px;
          border: 1px solid rgba(226, 232, 240, 0.09);
          border-radius: 18px;
          pointer-events: none;
          z-index: 2;
        }

        .heroActions {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 16px;
          margin: 0;
          flex-wrap: wrap;
        }

        .heroProofRow {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 0;
          color: rgba(203, 213, 225, 0.72);
          font-size: 0.82rem;
          font-weight: 440;
          margin-top: 14px;
        }

        .heroProofRow span {
          display: inline-flex;
          align-items: center;
        }

        .heroProofRow span + span::before {
          content: "";
          width: 4px;
          height: 4px;
          border-radius: 50%;
          background: rgba(148, 163, 184, 0.52);
          margin: 0 14px;
        }

        .heroDemoLabel {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 0.75rem;
          font-weight: 600;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          margin-bottom: 12px;
        }

        .featureGrid {
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 16px;
          margin-top: 24px;
          padding-bottom: 92px;
        }

        /* Matches .bentoCard below exactly — same editorial, left-aligned
           card language used throughout the rest of the page, instead of
           the centered icon-over-title-over-paragraph layout this used to
           have (which read as a generic templated feature grid). */
        .featureCard {
          display: flex;
          flex-direction: column;
          gap: 12px;
          min-width: 0;
          text-align: left;
          background: linear-gradient(180deg, rgba(17, 24, 39, 0.86), rgba(9, 9, 11, 0.88));
          border: 1px solid rgba(148, 163, 184, 0.15);
          border-radius: 8px;
          padding: 26px;
          box-shadow: 0 1px 0 rgba(255,255,255,0.04) inset;
          transition: transform 0.18s ease, border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
        }

        .featureCard:hover {
          transform: translateY(-2px);
          background: linear-gradient(180deg, rgba(23, 31, 45, 0.94), rgba(12, 16, 24, 0.94));
          border-color: rgba(148, 163, 184, 0.28);
          box-shadow: 0 18px 40px rgba(0, 0, 0, 0.34);
        }

        .featureTop {
          display: flex;
          align-items: center;
          gap: 10px;
        }

        .featureIcon {
          width: 38px;
          height: 38px;
          border-radius: 10px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          background: rgba(148, 163, 184, 0.1);
          color: #cbd5e1;
          border: 1px solid rgba(148, 163, 184, 0.18);
        }

        .featureLabel {
          font-size: 0.68rem;
          font-weight: 700;
          letter-spacing: 0.12em;
          text-transform: uppercase;
          color: #94a3b8;
        }

        .featureCard h3 {
          font-size: 1.06rem;
          font-weight: 700;
          margin: 0;
          color: #f8fafc;
          letter-spacing: -0.01em;
        }

        .featureCard p {
          color: #94a3b8;
          line-height: 1.65;
          font-size: 0.88rem;
          margin: 0;
        }

        .featuresIntro {
          max-width: 740px;
          margin: 0 auto;
          text-align: center;
          color: rgba(203, 213, 225, 0.72);
          font-size: 1rem;
          line-height: 1.6;
        }

        .featuresIntro p {
          margin: 0;
        }

        .landingAboutWrap .bentoSection {
          max-width: 1180px;
        }

        .landingAboutWrap .bentoGrid {
          grid-template-columns: repeat(3, minmax(0, 1fr));
          grid-template-areas:
            "permissions permissions permissions"
            "mcp mcp crdt"
            "mcp mcp relay"
            "comments comments audit"
            "dual proposals audit";
          gap: 16px;
          align-items: stretch;
        }

        .landingAboutWrap .bentoCard {
          min-width: 0;
          border-radius: 8px;
          padding: 26px;
          gap: 12px;
          background:
            linear-gradient(180deg, rgba(17, 24, 39, 0.86), rgba(9, 9, 11, 0.88));
          border: 1px solid rgba(148, 163, 184, 0.15);
          box-shadow: 0 1px 0 rgba(255,255,255,0.04) inset;
          overflow: hidden;
          transition: transform 0.18s ease, border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
        }

        .landingAboutWrap .bentoCard::after {
          display: none;
        }

        .landingAboutWrap .bentoCard:hover {
          transform: translateY(-2px);
          background:
            linear-gradient(180deg, rgba(23, 31, 45, 0.94), rgba(12, 16, 24, 0.94));
          border-color: rgba(148, 163, 184, 0.28);
          box-shadow: 0 18px 40px rgba(0,0,0,0.34);
        }

        .landingAboutWrap .bentoCard.hero {
          background:
            linear-gradient(180deg, rgba(17, 24, 39, 0.9), rgba(9, 9, 11, 0.9));
          border-color: rgba(148, 163, 184, 0.18);
        }

        .landingAboutWrap .bentoIcon {
          width: 38px;
          height: 38px;
          border-radius: 10px;
          background: rgba(148, 163, 184, 0.1) !important;
          color: #cbd5e1 !important;
          border: 1px solid rgba(148, 163, 184, 0.18);
        }

        .landingAboutWrap .bentoLabel {
          color: #94a3b8;
          opacity: 1;
          letter-spacing: 0.1em;
        }

        .landingAboutWrap .bentoTitle {
          color: #f8fafc;
          letter-spacing: 0;
        }

        .landingAboutWrap .bentoBody {
          color: #94a3b8;
          overflow-wrap: anywhere;
        }

        .landingAboutWrap .capDetail {
          min-width: 0;
          background: rgba(2, 6, 23, 0.45);
          border-color: rgba(148, 163, 184, 0.12);
        }

        .landingAboutWrap .codeKeyword,
        .landingAboutWrap .codeString {
          color: #93c5fd;
        }

        .landingAboutWrap .viewPill.active {
          color: #dbeafe;
          background: rgba(37, 99, 235, 0.16);
          border-color: rgba(96, 165, 250, 0.35);
          box-shadow: none;
        }

        @media (max-width: 1100px) {
          .featureGrid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }

          .landingAboutWrap .bentoGrid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            grid-template-areas:
              "permissions permissions"
              "mcp mcp"
              "crdt relay"
              "comments comments"
              "dual proposals"
              "audit audit";
          }
        }

        /* Scroll hint below hero CTA */
        .scrollHint {
          margin-top: 10px;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 6px;
          color: #334155;
          text-decoration: none;
          font-size: 0.75rem;
          font-weight: 600;
          letter-spacing: 0.1em;
          text-transform: uppercase;
          transition: color 0.2s;
          animation: scrollBounce 2s ease-in-out infinite;
        }

        .scrollHint:hover {
          color: #64748b;
        }

        @keyframes scrollBounce {
          0%, 100% { transform: translateY(0); opacity: 0.5; }
          50% { transform: translateY(6px); opacity: 1; }
        }

        /* Scroll quip bubble styles live in about.css (global) so they reach the ScrollHintComment component */

        /* About sections wrapper */
        .landingAboutWrap {
          position: relative;
          z-index: 1;
          padding-bottom: 120px;
          overflow-x: clip;
        }

        /* Dot grid in a pseudo-element so the mask never touches content */
        .landingAboutWrap::after {
          content: "";
          position: absolute;
          inset: 0;
          pointer-events: none;
          z-index: 0;
          background-image: radial-gradient(rgba(255,255,255,0.07) 1px, transparent 1px);
          background-size: 28px 28px;
          /* Dots fade from invisible at top to visible toward bottom */
          -webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.3) 20%, rgba(0,0,0,0.7) 50%, #000 80%);
          mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.3) 20%, rgba(0,0,0,0.7) 50%, #000 80%);
        }

.landingAboutWrap > * {
          position: relative;
          z-index: 1;
        }

        /* About-section hero title block */
        .landingAboutHero {
          position: relative;
          z-index: 1;
          padding: 100px 48px 64px;
          text-align: center;
          max-width: 780px;
          margin: 0 auto;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 20px;
        }

        .landingAboutH2 {
          font-size: 5rem;
          font-weight: 900;
          line-height: 1.0;
          letter-spacing: -0.04em;
          margin: 0;
          color: #fff;
        }

        @media (max-width: 768px) {
          .landingContent {
            padding: 0 16px;
          }

          .landingNav {
            grid-template-columns: 1fr auto;
            row-gap: 14px;
            padding: 16px 0 12px;
          }

          .landingLogo {
            gap: 10px;
          }

          .logoIcon,
          .logoIcon img {
            width: 42px;
            height: 42px;
          }

          .landingLogo h1 {
            font-size: 1.55rem;
          }

          .navLinks {
            grid-column: 1 / -1;
            grid-row: 2;
            width: 100%;
            gap: clamp(18px, 7vw, 32px);
          }

          .navLinks a {
            font-size: 0.9rem;
          }

          .navAction {
            grid-column: 2;
            grid-row: 1;
          }

          .heroSection {
            min-height: auto;
            padding-top: 28px;
          }

          .heroTitle {
            font-size: clamp(2rem, 8.8vw, 3.2rem);
            line-height: 1.02;
            margin-bottom: 14px;
          }

          .heroSubtitle {
            font-size: 1rem;
            margin-bottom: 18px;
          }

          .heroDemoInline {
            width: calc(100vw - 20px);
            max-width: none;
            margin-left: calc(50% - 50vw + 10px);
            margin-right: calc(50% - 50vw + 10px);
          }

          .heroProofRow {
            flex-wrap: wrap;
            row-gap: 8px;
          }

          .featureGrid { grid-template-columns: 1fr; }
          .featureCard {
            padding: 24px;
          }
          .landingAboutWrap .bentoGrid {
            grid-template-columns: 1fr;
            grid-template-areas:
              "permissions"
              "mcp"
              "crdt"
              "relay"
              "comments"
              "dual"
              "proposals"
              "audit";
          }
          .landingAboutWrap .bentoCard {
            padding: 22px;
          }
          .landingAboutHero { padding: 60px 18px 40px; }
          .landingAboutH2 { font-size: 3rem; }
        }

        @media (max-width: 390px) {
          .navLinks {
            gap: 16px;
          }

          .navLinks a {
            font-size: 0.84rem;
          }

          .heroDemoInline {
            width: calc(100vw - 12px);
            margin-left: calc(50% - 50vw + 6px);
            margin-right: calc(50% - 50vw + 6px);
          }
        }
      `}</style>
    </div>
  );
}
