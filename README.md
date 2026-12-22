# Bato

A local desktop workspace where AI agents build software together, passing a baton from one to the next.

The name comes from *bastão*, Portuguese for baton. Whoever holds the baton is the only agent working on that task, and parallel work happens across tasks.

## Status

In development, and the name is provisional. The app opens, keeps projects, accounts, agents, tasks and documents, and runs Claude Code and Codex agents one step at a time, each task in its own worktree, up to the merge of its pull request. It has not been tried with real agents yet, so do not point it at a project you care about yet.

## Development

Requires Node 24 or newer and Git. Agents run through [Claude Code](https://code.claude.com/docs) or Codex, each signed in with your own subscription.

```bash
npm install
npm start         # builds and opens the app
npm run typecheck
npm test
npm run dist      # an installer for this computer, in release/
```

The installers for macOS (Apple silicon and Intel) and Windows are built by the `installers` workflow. They are not signed yet, so the system warns before opening them.
