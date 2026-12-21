# Bato

A local desktop workspace where AI agents build software together, passing a baton from one to the next.

The name comes from *bastão*, Portuguese for baton. Whoever holds the baton is the only agent working on that task, and parallel work happens across tasks.

## Status

In development, and the name is provisional. The app opens, keeps projects, accounts, agents, tasks and documents, and runs Claude Code agents one step at a time. Worktrees, pull requests and merges come next, so do not point it at a project you care about yet.

## Development

Requires Node 24 or newer, Git, and [Claude Code](https://code.claude.com/docs) for running agents.

```bash
npm install
npm start         # builds and opens the app
npm run typecheck
npm test
```
