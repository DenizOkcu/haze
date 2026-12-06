# Haze Remote and the local workflow operator

Status: proposed architecture. The initial integration on this branch moves the existing LAN remote into Haze. The Internet connection, board and workflow operator described below are subsequent implementation milestones.

## Outcome

Install one Haze CLI on a laptop, workstation or VPS. From Haze Build, pair the host, create a task on its project board, and let a separate Haze session own each stage of the workflow. Open any running stage's terminal from the task to watch, answer a question, or interrupt. Closing the browser or losing connectivity leaves the host in charge of the queue.

Haze owns local execution, the projects and the board. Haze Build owns the browser experience and the connection between browser and host. The former standalone Haze Remote package can be deprecated after the integrated command and browser bundle are verified in production.

## Components and current baseline

| Component | Responsibility |
|---|---|
| Haze CLI | Model configuration, tools, approval flows, terminal rendering, goal results and durable Haze sessions |
| Remote adapter | Device enrollment, authenticated transport, bounded event delivery and terminal reattachment |
| Local operator | Project registration, board writes, stage scheduling, checkout ownership, recovery and mapping from tasks to Haze sessions |
| Haze Build | Account and device setup, board and terminal presentation, connectivity status, and transient message forwarding when a direct path is unavailable |

The existing remote supports several PTY-backed Haze instances, attach and reconnect, and LAN-only WebRTC. This branch packages that path as `haze remote`, launches the installed Haze CLI directly, and publishes worker observations through native hooks. The existing signaling service can still serve the same `/remote/` route. WAN connectivity requires a new transport path.

## Project files and ownership

A project has one owner host and one anchor Git repository, even when it contains work in several repositories. Register the anchor and each checkout on the host. A browser chooses registered checkout IDs. Versioned configuration names logical repositories and roles. Local mapping resolves those names to approved canonical paths on this host. A clone on another host can use different filesystem paths and reconnect the same logical repositories explicitly.

Proposed layout in the anchor repository:

```text
.haze/project.json                       # schema version, project ID, checkout IDs
.haze/workflow.json                      # stage order, role configuration, transition rules
.haze/tasks/<task-id>.json                # title, requirements, stage, status, dependencies
.haze/tasks/<task-id>/spec.md             # specification and clarifications
.haze/tasks/<task-id>/plan.md             # implementation plan
.haze/tasks/<task-id>/tasks.md            # ordered implementation steps
.haze/tasks/<task-id>/implementation.md   # changes and reproducible validation summary
.haze/tasks/<task-id>/review.md           # findings and disposition
.haze/tasks/<task-id>/reconcile.md         # final evidence alignment or return decision
```

Files are ordinary human-readable Git inputs. Registering a project creates an empty board. The operator writes only after the current revision is verified and confirms completion after an atomic replacement. Begin with one canonical record per task and explicit revision conflicts. Handoff artifacts are written before the task revision references them. Preserve the previous task revision if a multi-file update fails. Use a host-local ownership lock to prevent two operators from scheduling the same project. An external edit or a Git checkout during an active run must surface a conflict instead of discarding it. Git commits and pushes are explicit user actions.

Under the user's local Haze directory, retain host credentials, checkout mappings, session and terminal histories, and the execution journal used for idempotent restart recovery. Use the existing Haze settings and session store where possible. Exclude machine paths, model keys, pairing credentials and raw terminal transcripts from project files. Git stores the board and reviewed handoffs. The host journal stores live process state.

## Workflow semantics

Use stable stage IDs within each workflow revision. The default has seven stages. A custom workflow can change stages, agents, artifact bindings and transitions. Each agent configuration declares a model selector, prompt, steps and typed input and output artifacts. Each stage declares approval gates, timeout and bounded concurrency. New tasks stay drafts until the host acknowledges an explicit Mark ready action. The role and configuration used for each run are recorded with its revision. Validate model selectors against the host setup before admitting work. A task may target one or several approved checkouts. Acquire the required checkout leases before starting it. Start with one mutation-capable run per checkout. Add isolated Git worktrees for parallel writes later.

| Stage | Agent receives | Handoff and transition |
|---|---|---|
| Specify | Task brief and project rules | `spec.md` with requirements, user scenarios and acceptance criteria |
| Clarify | Specification and open questions | Update `spec.md` with answers or record a skip when no material questions remain |
| Plan | Specification and approved checkout context | `plan.md` and optional research, data model, contracts and quickstart artifacts |
| Tasks | Specification, plan and declared planning artifacts | `tasks.md` with ordered work, dependencies and validation |
| Implement | Tasks, plan and approved checkouts | Code changes, updated `tasks.md` and test evidence |
| Review | Requirements, diff and test evidence | `review.md` and a typed pass or fix verdict |
| Reconcile | Spec, plan, tasks, changes, test evidence and review | `reconcile.md` and structured acceptance or return to an earlier stage |

Each stage is a separate Haze session. Resolve declared inputs against the pinned workflow revision and the accepted outputs of prior stages. Validate required outputs before advancing. Artifact bindings use approved project-relative paths or typed references to host-controlled evidence such as diffs and tests. The default starts from Spec Kit's specification, planning and task artifacts, with Haze-specific Review and Reconcile decisions. The public Claude workflow also informs optional approval gates and bounded retries. [Spec Kit quickstart](https://github.github.io/spec-kit/quickstart.html) · [Claude Code AI Development Workflow](https://github.com/DenizOkcu/claude-code-ai-development-workflow)

Lifecycle states are queued, running, needs input, awaiting approval, blocked, interrupted and done. Stage and execution state are distinct. Store a stable run ID, attempt number, task revision and checkout lease. Launch uses an idempotency key before creating a process. A stage advances once from its authoritative result. An agent's terminal text alone never advances a task. Review distinguishes actual failed checks, actionable findings and user-cancelled work. Keep bounded per-stage output and show run history for retries.

## Sessions and interaction

Each stage runs without a host terminal attached. A Haze-owned interactive session under a PTY provides the same terminal when a browser attaches. Structured lifecycle events come from Haze itself, independently of terminal rendering. The operator uses the structured outcome to advance the board and offers an existing terminal snapshot with sequenced live output. The browser reconnects from the last acknowledged sequence or asks for a fresh snapshot after a replay gap.

Map one active input lease to each session. Read-only viewers can attach separately. Require a live, current lease and session ID for keystrokes, approvals and interrupts. Do not retry terminal input after disconnection. A human-input request appears on the card and in the terminal. It parks the stage in the same Haze session until a reply or the configured expiry. Timeout and machine shutdown must be distinguishable from ordinary agent failure.

## Host reliability and pairing

Use the same Haze command and host protocol on laptop and VPS. A long-running service uses systemd on Linux and launchd on macOS, with a foreground command for diagnosis. On laptops retain the existing optional wake assertion. On VPS use a dedicated OS user and locally configured credentials. The process opens an outbound authenticated connection, allowing a deployment without inbound ports on the host. Pairing is completed through a short-lived user code and explicit local confirmation. A service can use a separate local administration command to approve or revoke without logging pairing secrets to the service journal.

Store durable device identity and reconnect credentials privately on the host. Persist only the account-to-device mapping, public identity and operational metadata in Haze Build. Browser and host authenticate each other and encrypt project and terminal payloads end to end. Bind browser session, host identity and protocol version to the connection. When using a relay, require outbound authorization, expiry, replay protection and bounded traffic per connection. Clearly identify the trust placed in the hosted frontend, which has access to plaintext in the browser.

On browser disconnect the service continues queued work. On service restart reload the journal and reconcile with owned processes. If reliable reattachment is unavailable, mark the old run interrupted and offer an explicit retry. Queued work should dispatch after a successful recovery. Retain the existing LAN mode during WAN rollout.

## Verification and release

1. **Integrated LAN command.** Run `haze remote`, pair with the existing UI, launch two sessions, reconnect and verify terminal input, worker events and revoke. Verify the npm tarball and stage the Haze Build static mount change.
2. **Operator and project files.** Register an anchor plus a second checkout, create and version a task, run the seven-stage workflow, including a recorded Clarify skip, and exercise queue restart, stale edits, human input, cancellation, blocked review and checkout locking. Test against a deterministic Haze fixture before a live provider run.
3. **VPS and WAN.** Pair a fresh service from outside its network. Close the browser while work runs, reconnect to the same stage, submit a human reply, reboot the VPS, then recover visible task state. Test host revocation, expired codes and relay interruption.
4. **Review and cutover.** Test the published CLI with Haze Build on desktop, iPad and mobile. Document migration and rollback before marking the standalone package deprecated. Keep the old artifact available during the rollout.

Open review decisions are the initial relay deployment, which stage transitions default to human approval, and whether the first reviewer-to-implementation retry is automatic per project or always explicit. Start with an explicit approval option after Plan and a bounded retry policy.
