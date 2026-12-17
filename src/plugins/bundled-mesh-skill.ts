export const TAKO_MESH_SKILL_MARKDOWN = `---
name: tako-mesh
description: "Discover, launch, wake up, and chat directly with any local CLI or IDE AI session (Claude Code, Codex, Antigravity/agy, WorkBuddy, Grok, Pi, Trae, DSH Tako) on this machine via Tako Mesh MCP tools."
---

<!-- managed-by: tako-cli -->

# Tako Mesh — Cross-Client Local Session Collaboration

Use the \`tako_mesh\` MCP tools whenever the user asks to collaborate across local terminals/IDEs, inspect what another open window is doing, delegate a parallel review/subtask to a different AI tool, or hand off context between clients:

1. **\`tako_session_list\`**: List active online (\`running\` / \`idle_online\`) and resumable (\`offline_resumable\`) sessions across all local CLI and Desktop IDE tools. Your own session is marked \`is_self: true\`.
2. **\`tako_session_read\`**: Read normalized conversation turns from another session incrementally (\`since_turn\`) without disturbing it.
3. **\`tako_session_launch\`**: Launch a new collaborator session in any supported CLI or Desktop IDE. Set \`isolate_worktree: true\` when running parallel code edits in the same repository to prevent file conflicts.
4. **\`tako_session_chat\`**: Send a message to an existing or newly launched session (\`wait: true\` to wait synchronously for its reply, or \`wait: false\` to dispatch asynchronously). Tako Mesh automatically selects in-place RPC wake, managed PTY injection, hook mailbox, or headless resume, and guards against circular deadlocks.
`;
