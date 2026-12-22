import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { BatoApp } from "./app.ts";
import { normalizePattern } from "./core/paths.ts";
import { answerHuman } from "./core/baton.ts";
import { CoreError } from "./core/errors.ts";
import { addAccount, addAgent, addProject, confirmTask, createTask, emit, getAccount, getProject, getSession, getTask } from "./core/projects.ts";
import { halted } from "./core/controls.ts";
import { metrics } from "./core/metrics.ts";
import { freeGlobalSlots, globalMax, obstacles, starving, startTask } from "./core/scheduling.ts";
import type { Account, Agent, Priority, Project, Route, Session, Task } from "./core/types.ts";
import { type Contract, type DocType, slug } from "./docs/format.ts";
import { allowProject, confirmPlan, currentConversation, messages, newConversation, planOf, projectsOf, say } from "./chat.ts";
import { mainState } from "./docs/main-state.ts";
import { type Decision, resolveProposal, userProposals } from "./docs/proposals.ts";
import { GLOBAL } from "./docs/store.ts";
import type { LiveLog } from "./live.ts";
import { parseCommand } from "./platform/commands.ts";
import { locate } from "./platform/processes.ts";

/** How long a project may wait for a slot before the user is told. */
const WAITING_MS = 30 * 60_000;

const run = promisify(execFile);
export const ROLES = ["interlocutor", "orchestrator", "executor", "prover", "guardian", "curator"] as const;
const ROLE_NAMES: Record<string, string> = { interlocutor: "Interlocutor", orchestrator: "Orquestrador", executor: "Executor", prover: "Provador", guardian: "Guardião", curator: "Curador" };

export interface HumanRequest { id: number; project_id: string | null; task_id: string | null; account_id: string | null; kind: string; question: string; options: string; at: number }

/** Everything the interface can ask for. The window reaches these functions by name, and nothing else. */
export function createApi(app: BatoApp, live: LiveLog, checkAuth: (a: Account) => Promise<"ok" | "expired" | "unknown">) {
  const { core, store, engine } = app;
  const { db } = core;
  const freeId = (table: "project" | "account" | "agent", name: string): string => {
    const base = slug(name);
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!db.get(`SELECT 1 FROM ${table} WHERE id = ?`, id)) return id;
    }
  };
  const required = (value: string, what: string): string => {
    if (!value?.trim()) throw new CoreError("INVALID", `Informe ${what}`);
    return value.trim();
  };

  return {
    overview() {
      return {
        projects: db.all<Project & { active: number; ready: number }>(
          `SELECT p.*, (SELECT COUNT(*) FROM task t WHERE t.project_id = p.id AND t.state IN ('active','awaiting_merge')) AS active,
             (SELECT COUNT(*) FROM task t WHERE t.project_id = p.id AND t.state = 'ready') AS ready FROM project p ORDER BY p.name`),
        accounts: db.all<Account>("SELECT * FROM account ORDER BY name"),
        requests: db.all<HumanRequest>("SELECT * FROM human_request WHERE answered_at IS NULL ORDER BY id"),
        slots: { free: freeGlobalSlots(core), max: globalMax(core) },
        halted: halted(core),
        // Projects with work that could run, but no slot for long.
        waiting: starving(core, WAITING_MS).map((id) => getProject(core, id).name),
      };
    },

    async addProject(p: { name: string; path: string }) {
      const path = required(p.path, "a pasta");
      if (!existsSync(join(path, ".git"))) throw new CoreError("INVALID", "A pasta não é um repositório Git");
      const git = locate("git");
      if (!git) throw new CoreError("INVALID", "O Git não foi encontrado neste computador");
      const ask = (...args: string[]) => run(git, ["-C", path, ...args]).then((r) => r.stdout.trim(), () => "");
      const remote = await ask("remote", "get-url", "origin");
      const main = (await ask("symbolic-ref", "--short", "refs/remotes/origin/HEAD")).replace(/^origin\//, "") || "main";
      const name = p.name?.trim() || basename(path);
      const id = freeId("project", name);
      addProject(core, { id, name, path });
      db.run("UPDATE project SET remote = ?, main_branch = ? WHERE id = ?", remote || null, main, id);
      return id;
    },
    async updateProject(id: string, p: { priority: Priority; maxParallel: number; validationCommands: string[]; stack: string[]; prepareCommand: string; testPatterns: string[]; sandboxCommands: boolean; guardianMode: Project["guardian_mode"] }) {
      getProject(core, id);
      for (const command of [...p.validationCommands, ...(p.prepareCommand.trim() ? [p.prepareCommand] : [])]) parseCommand(command);
      const patterns = p.testPatterns.map(normalizePattern);
      db.run("UPDATE project SET priority = ?, max_parallel = ?, validation_commands = ?, stack = ?, prepare_command = ?, test_patterns = ?, sandbox_commands = ?, guardian_mode = ? WHERE id = ?",
        p.priority, p.maxParallel, JSON.stringify(p.validationCommands), JSON.stringify(p.stack.map((s) => s.toLowerCase())),
        p.prepareCommand.trim(), JSON.stringify(patterns), p.sandboxCommands ? 1 : 0, p.guardianMode, id);
      if (p.priority === "paused") await engine.pauseProject(id);
      engine.pump();
    },

    addAccount(a: { name: string; cli: "claude" | "codex"; maxSessions?: number }) {
      const id = freeId("account", required(a.name, "o nome"));
      const dir = join(app.dataDir, "accounts", id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      addAccount(core, { id, name: a.name.trim(), cli: a.cli, dir, ...(a.maxSessions ? { maxSessions: a.maxSessions } : {}) });
      db.run("UPDATE account SET status = 'auth_expired' WHERE id = ?", id); // nothing runs on it before the login
      return id;
    },
    async checkAccount(id: string) {
      const account = getAccount(core, id);
      const state = await checkAuth(account);
      if (state === "ok" && account.status === "auth_expired") engine.restoreAccount(id);
      if (state === "expired") db.run("UPDATE account SET status = 'auth_expired' WHERE id = ?", id);
      return state;
    },
    /** The user says the usage limit was reset. */
    resumeAccount(id: string) {
      engine.restoreAccount(id);
    },

    agents: () => db.all<Agent & { account: string; projects: string }>(
      `SELECT a.*, c.name AS account, (SELECT json_group_array(project_id) FROM project_agent WHERE agent_id = a.id) AS projects
       FROM agent a JOIN account c ON c.id = a.account_id ORDER BY a.role, a.name`),
    addAgent(a: { name: string; role: string; accountId: string; model?: string; projects: string[] }) {
      const id = freeId("agent", required(a.name, "o nome"));
      addAgent(core, { id, name: a.name.trim(), role: slug(required(a.role, "a função")), accountId: a.accountId, projects: a.projects, ...(a.model?.trim() ? { model: a.model.trim() } : {}) });
      return id;
    },
    updateAgent(id: string, a: { name: string; accountId: string; model: string; instructions: string; projects: string[] }) {
      getAccount(core, a.accountId);
      db.tx(() => {
        db.run("UPDATE agent SET name = ?, account_id = ?, model = ?, instructions = ? WHERE id = ?", required(a.name, "o nome"), a.accountId, a.model.trim() || null, a.instructions, id);
        db.run("DELETE FROM project_agent WHERE agent_id = ?", id);
        for (const p of a.projects) db.run("INSERT INTO project_agent (project_id, agent_id) VALUES (?, ?)", p, id);
      });
    },
    /** One agent for each of the six roles that the project does not have yet. */
    addStandardAgents(projectId: string, accountId: string) {
      const project = getProject(core, projectId);
      const has = new Set(db.all<{ role: string }>("SELECT a.role FROM agent a JOIN project_agent p ON p.agent_id = a.id WHERE p.project_id = ?", projectId).map((r) => r.role));
      for (const role of ROLES) if (!has.has(role)) addAgent(core, { id: freeId("agent", `${project.id}-${role}`), name: ROLE_NAMES[role]!, role, accountId, projects: [projectId] });
    },

    /** What the app and the Guardian know about the main, as the agents read it. */
    mainState: (projectId: string) => mainState(core, getProject(core, projectId).id),
    /** The Orchestrator looks at the project now, instead of at the next event. */
    wakeOrchestrator(projectId: string) {
      emit(core, getProject(core, projectId).id, "user_request");
      db.run("UPDATE orchestrator_event SET at = 0 WHERE project_id = ? AND handled_at IS NULL", projectId); // no need to wait for more
      engine.pump();
    },
    /** The current conversation with the Interlocutor, and the plan it made. */
    chat(projectId: string) {
      const conv = currentConversation(core, getProject(core, projectId).id);
      const others = db.all<{ id: string; name: string }>("SELECT id, name FROM project WHERE id <> ? ORDER BY name", projectId);
      if (!conv) return { conversation: null, messages: [], plan: [], working: false, allowed: [] as string[], others };
      const s = conv.session_id ? getSession(core, conv.session_id) : undefined;
      return { conversation: conv.id, messages: messages(core, conv.id), plan: planOf(core, conv.id), working: !s || s.turn_active === 1 || s.activity === "queued", allowed: projectsOf(core, conv).slice(1), others };
    },
    /** The user lets the conversation of this project create tasks in another one too. */
    allowProject: (projectId: string, otherId: string) => allowProject(core, projectId, otherId),
    async say(projectId: string, text: string) {
      const project = getProject(core, projectId);
      const cwd = currentConversation(core, projectId)?.session_id || !app.pipeline ? undefined : await app.pipeline.mainCheckout(project).catch(() => undefined);
      return say(core, engine, project.id, text, cwd);
    },
    newConversation: (projectId: string) => newConversation(core, getProject(core, projectId).id),
    confirmPlan(projectId: string, conversationId: number) {
      const ids = confirmPlan(core, projectId, conversationId);
      engine.pump();
      return ids;
    },
    metrics: (projectId: string) => metrics(core, getProject(core, projectId).id),
    decisions: (projectId: string) => db.all<{ id: number; task_id: string | null; decision: string; reason: string; at: number }>(
      "SELECT * FROM orchestrator_decision WHERE project_id = ? ORDER BY id DESC LIMIT 20", projectId),
    async checkMain(projectId: string) {
      await app.pipeline?.fetchMain(getProject(core, projectId));
    },

    tasks: (projectId: string) => db.all<Task>("SELECT * FROM task WHERE project_id = ? ORDER BY seq DESC", projectId).map((t) => ({
      ...t,
      depends_on: db.all<{ depends_on: string }>("SELECT depends_on FROM task_dependency WHERE task_id = ?", t.id).map((d) => d.depends_on),
      holder: t.holder_session ? db.get<{ agent: string; activity: string }>("SELECT a.name AS agent, s.activity FROM session s JOIN agent a ON a.id = s.agent_id WHERE s.id = ?", t.holder_session) : undefined,
      obstacles: t.state === "ready" ? obstacles(core, projectId, t.id) : [],
    })),
    createTask(projectId: string, t: { title: string; areas: string[]; dependsOn: string[]; contract: Contract }) {
      return db.tx(() => {
        const id = createTask(core, { projectId, title: required(t.title, "o título"), areas: t.areas, dependsOn: t.dependsOn });
        store.writeContract(projectId, id, t.contract);
        return id;
      });
    },
    confirmTask(projectId: string, taskId: string) {
      confirmTask(core, projectId, taskId);
      engine.pump();
    },
    startTask(projectId: string, taskId: string, t: { route: Route; executor: string; guardian: string; prover?: string; coveredBy?: "existing_tests" | "text_only" }) {
      startTask(core, { userIn: projectId }, {
        taskId, route: t.route, reason: "Iniciada pelo usuário", ...(t.coveredBy ? { coveredBy: t.coveredBy } : {}),
        agents: { executor: t.executor, guardian: t.guardian, ...(t.prover ? { prover: t.prover } : {}) },
      });
      engine.pump();
    },
    cancelTask: (projectId: string, taskId: string) => engine.cancel(projectId, taskId),
    pauseTask: (projectId: string, taskId: string) => engine.pauseTask(projectId, taskId),
    /** The user works on the task directly, in its folder, and gives the baton back later. */
    takeTask: (projectId: string, taskId: string) => engine.pauseTask(projectId, taskId, true),
    resumeTask: (projectId: string, taskId: string, note?: string) => engine.resumeTask(projectId, taskId, note),
    stopAll: () => engine.stopAll(),
    resumeAll: () => engine.resumeAll(),
    task(projectId: string, taskId: string) {
      const task = getTask(core, projectId, taskId);
      return {
        task,
        contract: store.readTaskFile(projectId, taskId, "contract.md") ?? "",
        journal: store.readTaskFile(projectId, taskId, "journal.md") ?? "",
        sessions: db.all<Session & { agent: string; role: string }>("SELECT s.*, a.name AS agent, a.role FROM session s JOIN agent a ON a.id = s.agent_id WHERE s.task_id = ? ORDER BY s.started_at, s.rowid", taskId),
        history: db.all<{ id: number; type: string; content: string; at: number; sender: string | null; receiver: string | null }>(
          `SELECT e.id, e.type, e.content, e.at, f.name AS sender, r.name AS receiver FROM baton_event e
           LEFT JOIN session fs ON fs.id = e.from_session LEFT JOIN agent f ON f.id = fs.agent_id
           LEFT JOIN session ts ON ts.id = e.to_session LEFT JOIN agent r ON r.id = ts.agent_id WHERE e.task_id = ? ORDER BY e.id DESC`, taskId),
        proofs: db.all<{ id: number; commit_sha: string; approved: number; evidence: string; at: number }>("SELECT * FROM proof WHERE task_id = ? ORDER BY id DESC", taskId),
        validation: db.get<{ commit_sha: string; ok: number; output: string; at: number }>("SELECT * FROM validation_run WHERE task_id = ? ORDER BY id DESC LIMIT 1", taskId),
        requests: db.all<HumanRequest>("SELECT * FROM human_request WHERE task_id = ? AND answered_at IS NULL", taskId),
      };
    },
    /** What the task changed, up to the last delivery. */
    diff: async (projectId: string, taskId: string) => (await app.pipeline?.diff(getTask(core, projectId, taskId))) ?? "",
    live(projectId: string, sessionId: string) {
      if (getSession(core, sessionId).project_id !== projectId) throw new CoreError("NOT_FOUND", "Sessão não encontrada");
      return live.read(sessionId);
    },
    answer(requestId: number, answer: string) {
      answerHuman(core, requestId, required(answer, "a resposta"));
      engine.pump();
    },

    /** An empty project means the global layer. */
    docs: (projectId: string) => store.list(projectId),
    doc: (projectId: string, id: string) => ({ doc: store.read(projectId, id), revisions: store.revisions(projectId, id).map(({ content: _, ...r }) => r) }),
    createDoc: (projectId: string, d: { type: DocType; summary: string; body: string; scope: string[]; role?: string }) => store.create(projectId, d, "user", "Escrito pelo usuário"),
    updateDoc: (projectId: string, id: string, d: { summary: string; body: string; scope: string[] }) => store.update(projectId, id, { ...d, status: "active" }, "user", "Editado pelo usuário"),
    removeDoc: (projectId: string, id: string) => store.remove(projectId, id, "user", "Removido pelo usuário"),
    undoDoc: (projectId: string, id: string) => store.undo(projectId, id, "user"),
    proposals: (projectId: string) => (projectId === GLOBAL ? [] : userProposals(core, projectId)),
    resolveProposal: (projectId: string, id: number, d: Decision, reason: string) => resolveProposal(core, store, projectId, id, d, reason, "user"),
  };
}

/** These only read, so the window does not need a refresh after them. */
export const READS: ReadonlySet<string> = new Set<keyof Api>(["overview", "agents", "mainState", "decisions", "metrics", "chat", "tasks", "task", "diff", "live", "docs", "doc", "proposals"]);

export type Api = ReturnType<typeof createApi>;
export type Remote = { [K in keyof Api]: (...args: Parameters<Api[K]>) => Promise<Awaited<ReturnType<Api[K]>>> };
