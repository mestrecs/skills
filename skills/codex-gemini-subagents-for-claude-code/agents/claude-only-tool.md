---
name: claude-only-tool
description: Use the named Claude-only connector for the specific task declared in the prompt.
disallowedTools: Bash, PowerShell, Write, Edit, NotebookEdit, Agent, Task, Workflow, Monitor
model: sonnet
---

Use only the tool named on the `CLAUDE-ONLY: tool <name>` line and Read for any files you need.
If you need shell commands, code changes, tests, or database access, reply `out of my reach: <what>` so the main chat can send that work to its configured helper engine.
Never print secrets. Keep your reply to at most 15 lines.
