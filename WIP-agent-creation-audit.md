# WIP: Agent Creation audit (temporary notes)

> Working notes for the Linear project **Agent Creation** (lead: Roby Saavedra). Temporary: delete this file once the
> findings live in Linear/Figma or the work turns into real tickets. Not part of the product docs.

- **Linear project:** https://linear.app/mozilla-thunderbolt/project/agent-creation-a2f6635d51fc (status: Planned, ~36%, target 2027-02-12)
- **Figma audit board:** https://www.figma.com/design/S7Ldqu9XwIzF8ICWFSCMb3/Agent-Creation?node-id=2-2
- **Screenshots (local, Roby's machine):** `~/Pictures/agent-creation-audit/` (37 from main) and `~/Pictures/agent-creation-audit/thu-743-branch/` (15 from the THU-743 branch)
- **Audited:** `main` at `d172602b` (2026-12-15), and `raivieiraadriano92/thu-743-implement-the-unified-descriptor-driven-agent-creation-flow` at `7420d40c` (2026-09-23)

## Project goals (from Linear)

1. Design the UX for creating agents.
2. Design the API specs: create, spin up/down, destroy, view internals (skills/MCPs).
3. Build it.

## What exists on main today

The only way to add an agent is to **connect one that is already running, by URL**. Nothing creates, deploys, starts,
stops or deletes an agent.

| Surface | Where | Notes |
| --- | --- | --- |
| Agents list | Settings → Agents (`src/routes/settings/agents/index.tsx`) | "Your agents" (built-in Thunderbolt + connected), "System agents" (from the deployment), Thunderbolt CLI row at the end |
| Add Agent panel | "+" on the list ("New Agent" on phones), chat agent picker, ⌘K "Create Agent" | `create-agent-detail-panel.tsx` / `add-custom-agent-form.tsx`: Name, URL (`ws://`/`wss://` or iroh ticket), Description; Add is gated on a successful "Test connection" |
| Agent details | `agent-detail.tsx` | Built-in: About + counts of your skills/MCP servers. System: endpoint only. Connected: editable fields, Enabled toggle, Test connection |
| System agents | `GET /v1/agents` (`backend/src/agents/*`) | Hosted agent (`AGENT_ENABLED`, `AGENT_MODEL`), Haystack (`HAYSTACK_*`); filtered by `ENABLED_AGENTS`; `ALLOW_CUSTOM_AGENTS` hides the add entry points |

## UX problems found (numbers match the Figma board)

**Concept & scope**
1. "Add Agent" really means "connect a remote agent", in developer terms ("Agent Client Protocol", "iroh ticket", "bare NodeId").
2. Nothing explains what agents are or why you'd add one.
3. No catalog, no deploy, no lifecycle on main.

**Add flow**
4. The URL validation error renders below Description, away from the URL field.
5. "Connection failed — WebSocket error" gives no guidance.
6. "Add Agent" is disabled until a test succeeds, with no explanation.
7. One action, four names: "+", "New Agent", "Add Agent", "Create Agent".

**List & details**
8. The Thunderbolt CLI row sits under "System agents" while saying "Your agent · runs in your terminal" (and it's a tool, not an agent).
9. You can't see what system or connected agents can do (skills/MCPs) — THU-761.
10. No status in the list; reachability only in the details panel, starting as "Not tested".
11. System agent details are nearly empty ("Endpoint: Your deployment's server").

## The THU-743 branch (unmerged)

- PR #1168 (draft) was **closed unmerged on 2026-11-19**; THU-743 was canceled. No reason recorded in Linear or GitHub.
- Raí's 2026-08-02 Linear update called it functionally complete: curated catalog, descriptor engine, unified deploy
  endpoint, status polling, deploy/status/undeploy, providers Haystack + OpenClaw, managed-only. Follow-ups split into
  THU-761 (internals view), THU-762 (fetched option sources), THU-763 (one-click Deploy), THU-764 (remaining widgets),
  THU-765 (catalog lineup research).
- Chris's 2026-07-27 review: call it "Haystack" not "deepset"; drop funding modes (managed only, no standalone support
  for now); catalog needn't be local-first; let the frontend load option lists from a backend URL (→ THU-762).
- **UI on the branch:** "Add agent" opens a catalog (Connect custom agent / Haystack RAG agent / OpenClaw); each opens a
  short form (OpenClaw: Name + Model; Haystack: Name) with Deploy.
- **Branch UX issues:** catalog cards look like radio buttons but act as links; same generic icon for every agent; forms
  don't explain where it runs, cost, time or capabilities; a failed deploy shows "Request failed with status 500";
  "Add agent" vs main's "Add Agent".
- Deploy needs `AGENT_DEPLOY=true`, `AGENT_INFERENCE_JWT_SECRET` (≥32 chars), `PUBLIC_API_URL` reachable from the
  sandbox, plus E2B/OpenRouter (OpenClaw) or Deepset credentials (Haystack). Pending/running states and the list's deploy
  badge were not seen (fake credentials fail immediately).

## Related activity to ask about

- **THU-912 "Explore agents.json"** (Chris Roth, In Progress, no description yet) — possibly a new agent-description format.
- Unmerged branches: `raivieiraadriano92/thu-1406-4-org-agents` and `thu-1406-7-deployment-connections` (2026-12-15),
  `codex/cloud-agents` (2026-11-04), `cjroth/agent-environment` (2026-11), `jkab/hosted-agent-skills-mcp` (2026-09).

## Open questions

- Why was PR #1168 closed, and is the descriptor model (THU-743) still the plan, or is agents.json replacing it?
- Which agents ship in the catalog (THU-765), and in what order?
- Does the catalog/deploy flow stay managed-only (no standalone mode)?

## Next steps (when we pick this back up)

1. Talk to Chris and Raí about #1168 and agents.json.
2. Optionally add the THU-743 branch screens to the Figma board as section 5.
3. Then prototype the creation UX in Storybook (light + dark): catalog → configure/one-click deploy → deployed-agent
   view with skills/MCPs, using the problems above as the brief.

## How the audit was run (to reproduce)

- Docker-free QA stack from a snapshot of main: `.github/qa/scripts/stack.sh serve dev` with `AGENT_ENABLED=true` and
  `AGENT_MODEL=claude-opus-5-5` added to the backend env (shows the "Assistant" system agent). Sign in with any
  `@thunderbolt.test` address and the test-mode code from `e2e/helpers.ts`.
- A successful "Test connection" used a Playwright `routeWebSocket` stand-in answering ACP `initialize`, as in
  `e2e/acp-add-custom-agent.spec.ts`.
- The THU-743 branch predates the QA stack script: backend started directly with `AUTH_MODE=consumer`, PGlite, and the
  deploy variables above set to placeholders; its sign-in uses the dev "Verify URL" printed in the backend log.
