"use client";

import React from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "../../components/ui/index.js";

function A(props: { href: string; children: React.ReactNode }) {
  return (
    <a href={props.href} target="_blank" rel="noopener noreferrer" className="a2Link">
      {props.children}
    </a>
  );
}

export default function AboutPage() {
  const router = useRouter();

  return (
    <main className="a2Shell">
      <header className="a2Nav">
        <a className="a2Brand" href="/">
          <img src="/logo.svg" alt="Insync" width={26} height={26} />
          <span>Insync</span>
        </a>
        <Button variant="ghost" className="a2Back" onClick={() => router.push("/")}>
          <ArrowLeft size={15} /> Home
        </Button>
      </header>

      <div className="a2Content">

        <div className="a2Hero">
          <p className="a2Kicker">What we built and why</p>
          <h1 className="a2Title">A document workspace designed around AI from the start</h1>
          <p className="a2Lead">
            Most collaboration tools were built for humans and retrofitted for AI. We started over.
            Insync is a <em>real-time document runtime</em> where humans and AI agents are equal
            participants — same permissions model, same session, same document.
          </p>
        </div>

        <div className="a2Divider" />

        <section className="a2Section">
          <h2>The problem we're solving</h2>
          <p>
            When people try to use <em>AI in their writing workflow</em> today, they paste text into
            a chat window, get a response, and manually copy it back. That's not collaboration —
            that's copy-paste with extra steps. The document and the AI live in completely separate
            worlds, and keeping them in sync is entirely the human's job.
          </p>
          <p>
            Even the tools that try to integrate AI treat it as a second-class feature. There's a
            special "AI sidebar" or a dedicated "AI mode." The AI can't see what anyone else is
            doing, can't leave a comment, can't propose an edit that gets reviewed like any other
            change. <strong>It's bolted on.</strong>
          </p>
          <p>
            We think that's the wrong model. If an AI agent is doing useful work on a document,
            it should show up as a collaborator — visible in the activity log, constrained by the
            same access rules as everyone else, and <em>accountable</em> for what it changes.
          </p>
        </section>

        <section className="a2Section">
          <h2>How Insync works</h2>
          <p>
            At its core, Insync is a <A href="https://en.wikipedia.org/wiki/Conflict-free_replicated_data_type"><strong>CRDT</strong>-backed document</A> — built
            on <A href="https://yjs.dev"><strong>Yjs</strong></A> — that keeps every participant
            perfectly in sync in real time. That includes humans typing in a browser tab and{" "}
            <A href="https://en.wikipedia.org/wiki/Intelligent_agent"><em>AI agents</em></A> reading
            or writing through the{" "}
            <A href="https://modelcontextprotocol.io"><strong>Model Context Protocol (MCP)</strong></A>.
          </p>
          <p>
            <A href="https://modelcontextprotocol.io"><strong>MCP</strong></A> is an open standard
            for connecting <A href="https://en.wikipedia.org/wiki/Large_language_model"><em>large language models (LLMs)</em></A> to
            tools and data. In Insync, it means any MCP-compatible agent —{" "}
            <A href="https://claude.ai">Claude</A>,{" "}
            <A href="https://openai.com/gpt-4o">GPT-4o</A>,{" "}
            <A href="https://gemini.google.com">Gemini</A>, or your own internal model — can join a
            live document session without any custom integration. They call the same tools a human
            uses: read the document, propose an edit, leave a comment, check who has access.
          </p>
          <p>
            The document always exists in two forms simultaneously:{" "}
            <strong>Rich Text</strong> for humans and clean{" "}
            <A href="https://www.markdownguide.org"><strong>Markdown</strong></A> for agents. Both
            are live projections of the same underlying{" "}
            <A href="https://en.wikipedia.org/wiki/Conflict-free_replicated_data_type">CRDT</A> state.
            When you edit in Rich Text, the agent sees the Markdown update immediately, and vice
            versa. <em>No sync delay, no conversion step.</em>
          </p>
        </section>

        <section className="a2Section">
          <h2>Permissions that actually mean something</h2>
          <p>
            One of the things we care about most is that <em>the rules you set for humans apply
            equally to AI agents.</em> There are no bypass paths. If you lock a section so no one
            can edit it, an agent can't edit it either. If you give a model read-only access to a
            document, it literally cannot write to it — not even through the{" "}
            <A href="https://modelcontextprotocol.io">MCP API</A>.
          </p>
          <p>
            Permissions flow from workspace down to document down to individual sections. You can
            give <A href="https://claude.ai"><strong>claude-opus</strong></A> proposal rights on one
            document while keeping <A href="https://openai.com/gpt-4o"><strong>gpt-4o</strong></A>{" "}
            in a comment-only role on another. The same access control UI handles all of it.
          </p>
          <p>
            Every action is <strong>attributed and logged</strong>. You can see who wrote what, when,
            and whether the author was a human or a specific model. If an agent proposes a change,
            it shows up in the activity log as <em>"claude-opus / Opus 4 proposed an edit"</em> —
            not as a generic system action. Accountability is built in, not added on.
          </p>
        </section>

        <section className="a2Section">
          <h2>Edit proposals, not silent rewrites</h2>
          <p>
            Agents in Insync <strong>cannot silently overwrite</strong> your document. Every change
            an agent wants to make arrives as a <em>proposal</em> — a tracked diff you can review,
            accept, or reject. You see exactly what changed, why the agent changed it (if it left a
            comment), and who else has already reviewed the proposal.
          </p>
          <p>
            This isn't just a safety feature. It's what makes collaboration between humans and agents
            actually useful. You can ask an agent to rewrite a section and review its work the same
            way you'd review a colleague's{" "}
            <A href="https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/about-pull-requests">pull request</A>.
            Accept the parts that are good, reject the parts that aren't, and leave a comment
            explaining why.
          </p>
        </section>

        <section className="a2Section">
          <h2>Comments agents can actually read</h2>
          <p>
            Inline comments in Insync are <em>structured</em>. When you highlight text and leave a
            comment, Insync records not just the text of the comment but the exact passage you
            highlighted, the surrounding paragraph, and which block it sits in.
          </p>
          <p>
            That means an agent reading the document later can find <strong>exactly</strong> what
            you were referring to — even if the surrounding text has changed. Comments aren't
            floating annotations that drift; they're <em>anchored context</em> that both humans and
            agents can act on.
          </p>
        </section>

        <section className="a2Section">
          <h2>Who this is for</h2>
          <p>
            Insync is for teams that are already using AI in their work and want something more
            structured than a chat window. Engineering teams documenting systems. Product teams
            writing specs that <A href="https://en.wikipedia.org/wiki/Intelligent_agent">agents</A> help
            keep up to date. Research teams where multiple{" "}
            <A href="https://en.wikipedia.org/wiki/Large_language_model">models</A> contribute
            analysis alongside human writers.
          </p>
          <p>
            It's also for people building <em>agent workflows</em> who want a real document backend
            — not just file storage, but a live collaborative session their agents can participate
            in like any other user.
          </p>
        </section>

        <section className="a2Section">
          <h2>What's next</h2>
          <p>
            We're working on making agent onboarding faster — connect an{" "}
            <A href="https://modelcontextprotocol.io">MCP</A> client, point it at a document, and
            it should be contributing in under a minute. We're also expanding the permission model
            to cover finer-grained write scopes, so you can give an agent permission to edit only
            specific sections or content types.
          </p>
          <p>
            The long-term vision is simple: <em>a workspace where it genuinely doesn't matter
            whether a collaborator is human or AI.</em> Same interface, same rules, same
            accountability. Just people and agents getting work done together.
          </p>
        </section>

        <div className="a2Divider" />

        <div className="a2Cta">
          <h2>See it for yourself</h2>
          <p>Create a document, share the link with an agent, and see the magic happen.</p>
          <Button variant="primary" size="lg" onClick={() => router.push("/dashboard")}>
            Open workspace <ArrowRight size={16} />
          </Button>
        </div>

      </div>

      <style jsx>{`
        .a2Shell {
          min-height: 100vh;
          background: #04060c;
          color: #f1f5f9;
          font-family: var(--font-inter), sans-serif;
        }

        .a2Nav {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 20px 48px;
          border-bottom: 1px solid rgba(255,255,255,0.06);
          position: sticky;
          top: 0;
          background: rgba(4,6,12,0.85);
          backdrop-filter: blur(16px);
          -webkit-backdrop-filter: blur(16px);
          z-index: 100;
        }

        .a2Brand {
          display: flex;
          align-items: center;
          gap: 10px;
          text-decoration: none;
          font-size: 1.1rem;
          font-weight: 700;
          color: #fff;
          letter-spacing: -0.02em;
        }

        .a2Back {
          display: flex;
          align-items: center;
          gap: 6px;
          color: #64748b !important;
          font-size: 0.875rem;
        }

        .a2Back:hover { color: #fff !important; }

        .a2Content {
          max-width: 720px;
          margin: 0 auto;
          padding: 80px 32px 140px;
        }

        .a2Hero {
          margin-bottom: 64px;
        }

        .a2Kicker {
          font-size: 0.72rem;
          font-weight: 700;
          letter-spacing: 0.14em;
          text-transform: uppercase;
          color: #a855f7;
          margin: 0 0 20px;
        }

        .a2Title {
          font-size: clamp(2rem, 5vw, 3.2rem);
          font-weight: 800;
          line-height: 1.1;
          letter-spacing: -0.03em;
          color: #fff;
          margin: 0 0 28px;
        }

        .a2Lead {
          font-size: 1.2rem;
          color: #94a3b8;
          line-height: 1.75;
          margin: 0;
        }

        .a2Lead em {
          color: #e2e8f0;
          font-style: italic;
        }

        .a2Divider {
          height: 1px;
          background: linear-gradient(to right, transparent, rgba(255,255,255,0.08), transparent);
          margin: 64px 0;
        }

        .a2Section {
          margin-bottom: 56px;
        }

        .a2Section h2 {
          font-size: 1.35rem;
          font-weight: 700;
          color: #e2e8f0;
          letter-spacing: -0.02em;
          margin: 0 0 20px;
        }

        .a2Section p {
          font-size: 1.05rem;
          color: #64748b;
          line-height: 1.8;
          margin: 0 0 18px;
        }

        .a2Section p:last-child { margin-bottom: 0; }

        .a2Section strong {
          color: #cbd5e1;
          font-weight: 600;
        }

        .a2Section em {
          color: #94a3b8;
          font-style: italic;
        }

        :global(.a2Link) {
          color: #a78bfa;
          text-decoration: underline;
          text-decoration-color: rgba(167, 139, 250, 0.35);
          text-underline-offset: 3px;
          transition: color 0.15s, text-decoration-color 0.15s;
        }

        :global(.a2Link:hover) {
          color: #c4b5fd;
          text-decoration-color: rgba(196, 181, 253, 0.6);
        }

        :global(.a2Link strong) {
          color: inherit;
        }

        :global(.a2Link em) {
          color: inherit;
        }

        .a2Cta {
          text-align: center;
        }

        .a2Cta h2 {
          font-size: 2rem;
          font-weight: 800;
          color: #fff;
          letter-spacing: -0.03em;
          margin: 0 0 12px;
        }

        .a2Cta p {
          color: #64748b;
          font-size: 1rem;
          margin: 0 0 32px;
        }

        @media (max-width: 640px) {
          .a2Nav { padding: 16px 20px; }
          .a2Content { padding: 48px 20px 100px; }
        }
      `}</style>
    </main>
  );
}
