/** The example spec printed by `agentctl spec example` and shown in the README (a test keeps them in sync). */
export const EXAMPLE_SPEC = `---
task: TASK-42
agent: claude
# agent: glm  # Z.ai GLM Coding Plan via the claude-glm wrapper (models: glm-5.3, glm-5.3-flash)
# agent: agy  # Google Antigravity CLI, local only (model: gemini-4-hydrogen, effort low|medium|high; xhigh needs effort_pin)
model: claude-opus-5-5
effort: high
repos:
  - path: ~/src/sample-app
    worktree: ~/worktrees/sample-app-task-42
    base: main
    branch: task-42-notification-sound
# Links apply to the first repo; targets must exist.
links: [{from: .env.local, to: ~/src/sample-app/.env.local}]
# Read-only analysis (audit, CONSULT): a detached worktree (no branch:), no setup and no links, commits refused:
# read_only: true
# repos:
#   - path: ~/src/sample-app
#     worktree: ~/worktrees/sample-app-task-42-ro
#     base: main
# after: TASK-41
# after_verdict: [PASS, PARTIAL, GO]  # override accepted verdicts for every dependency
env:
  APP_TASK: TASK-42
report: ~/reports/task-42/TASK-42.md
---
Play a notification sound when a background task finishes.

- Reuse the existing audio bus; do not add new dependencies.
- Cover the new behaviour with a test.
- When you are done, write a short report (what changed, how you checked it,
  what is left) to ~/reports/task-42/TASK-42.md.
`;

/** READONLY0279: a read-only task in a detached worktree (a repo without branch:), shown in docs/examples/spec.md. */
export const READ_ONLY_EXAMPLE = `---
task: AUDIT-7
agent: codex
read_only: true
repos:
  - path: ~/src/sample-app
    worktree: ~/worktrees/sample-app-audit-7
    base: main
report: ~/reports/audit-7/AUDIT-7.md
---
Audit the error handling of the upload path. Do not change files; write the findings to ~/reports/audit-7/AUDIT-7.md.
`;

export const READ_ONLY_EXAMPLE_DOC = `## Read-only task in a detached worktree

\`read_only: true\` runs the agent in detached worktrees (a repo entry without \`branch:\`), skips setup and links and installs a Git hook that refuses commits; a \`branch:\` is refused. Typical for audits and CONSULT panels. \`agentctl queue audit-7.md\` queues it like any other spec.

Zadanie tylko do odczytu: \`read_only: true\` uruchamia agenta w odłączonym worktree (wpis repo bez \`branch:\`), pomija setup i dowiązania, a hook Git odrzuca commity; \`branch:\` jest odrzucany. Kolejkowanie: \`agentctl queue audit-7.md\`.
`;

