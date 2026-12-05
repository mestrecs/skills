# Guard Hook

Install `scripts/hooks/engine-guard.cjs` as a Claude Code `PreToolUse` command hook with matcher
`Agent|Task|Workflow|Bash|PowerShell|Monitor`. See [the hook reference](https://code.claude.com/docs/en/hooks).
In a shell command, quoted text and heredoc bodies are data, so writing or searching for the words `claude -p` is not blocked. Text after `bash -c`, `cmd /c`, `-Command` or `eval`, `$( )` substitutions, and a quoted program path in command position are still commands.

- The guard reads the user-level config and the chat key. A missing key file uses the new-chat policy.
  A missing session ID or malformed key denies recognized Claude launch requests.
- With Codex or Gemini selected, the guard checks `tool_input.prompt` for Agent and Task,
  the leading `//` comment of `tool_input.script` for Workflow, or the leading `#` comment
  of `tool_input.command` for a recognized shell launch. Only one declaration is accepted.
- `CLAUDE-ONLY: ceiling` requires a recent marker for each enabled external engine before Claude
  in the configured fallback order, starting with the active engine.
- For a connector exception, call Agent or Task with `subagent_type: "claude-only-tool"` and put
  `CLAUDE-ONLY: tool <name>` on its own line in the prompt. The type and name match case-insensitively.
  Setup installs the user-level agent and saves the approved connector names in `guard.toolExceptions`
  (default `[]`). A denial for an unknown connector lists the configured names and points to `reconfigure`.
  Shell and Workflow launches can use only the ceiling exception.
- A name in `guard.allowAgents` still authorizes the matching named Agent or Task when the declaration
  names that agent. The connector list never authorizes a general-purpose agent.
- The guard denies tool exceptions for `claude-only-tool` if `.claude/agents/claude-only-tool.md` exists
  under the working directory reported in the hook input. A project definition at that path can
  override the restricted user-level agent.
- A permitted exception appends one JSONL record to `guard.auditLog`. A failed append denies the
  exception. Unexpected hook errors exit 0 silently.

## Enforcement limits

A general-purpose subagent once used an allow-listed connector declaration to run shell commands,
edit files, and read a database in a chat routed to an external helper. The restricted agent removes
shell and file editing tools from its tool pool. Its instructions limit work to the named connector
and file reading, and send database or other general work back to the main chat for routing.

The hook checks the project agent path listed above. Reserve the name `claude-only-tool` for the
installed user definition, including when using other project agent paths or session overrides.
The guard checks the connector declaration at launch. The agent instructions govern which
inherited connector tools it uses. See the [Claude Code subagent documentation](https://code.claude.com/docs/en/sub-agents#restrict-which-tools-a-subagent-can-use).

Skill and WebFetch are not blocked on purpose: blocking Skill would stop the chat from using any skill, this one included, and WebFetch only reads a page. A skill declared with a forked context runs on Claude; if that matters, keep such skills out of external-engine chats.

The shell check catches direct Claude launches and common wrappers. Arbitrary shell programs,
other executable tools, Claude Code features that launch agents outside these hook events, and
modification of user-writable hook state cannot be contained by this routing hook. The marker and
tool declarations rely on trusted local writers and tool configuration. Use managed tool permissions
and OS isolation if preventing all indirect Claude launches is a requirement.
