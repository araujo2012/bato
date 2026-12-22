export const STATE: Record<string, string> = {
  draft: "Rascunho", ready: "Pronta", active: "Em andamento", awaiting_merge: "Aguardando merge", blocked: "Precisa de você", done: "Concluída", cancelled: "Cancelada",
};
export const ACTIVITY: Record<string, string> = {
  queued: "na fila", starting: "iniciando", working: "trabalhando", running_command: "executando um comando", waiting_baton: "esperando outro agente",
  waiting_files: "esperando arquivos", waiting_human: "esperando você", idle: "parou sem entregar", stalled: "sem sinais", limit_reached: "limite de uso atingido",
  auth_expired: "login necessário", crashed: "encerrou inesperadamente", finished: "terminou",
};
export const ROLE: Record<string, string> = { interlocutor: "Interlocutor", orchestrator: "Orquestrador", executor: "Executor", prover: "Provador", guardian: "Guardião", curator: "Curador" };
export const PRIORITY: Record<string, string> = { high: "Alta", normal: "Normal", low: "Baixa", paused: "Pausado" };
export const ACCOUNT: Record<string, string> = { ok: "Pronta", limit_reached: "Limite de uso atingido", auth_expired: "Precisa de login" };
export const OBSTACLE: Record<string, string> = {
  dependency_pending: "espera outra task", dependency_cancelled: "depende de uma task cancelada", files_reserved: "arquivos reservados por outra task",
  project_paused: "projeto pausado", no_global_slot: "sem vaga no app", no_project_slot: "sem vaga no projeto", no_account_slot: "sem vaga na conta", account_unavailable: "nenhuma conta disponível",
};
export const EVENT: Record<string, string> = {
  start: "começou com", pass: "passou para", call: "chamou", return: "devolveu para", take: "recolheu de", assign: "atribuiu a", to_human: "perguntou a você", from_human: "respondeu a", close: "encerrou",
  user_paused: "pausou a task", user_took: "assumiu o bastão", user_resumed: "devolveu o bastão",
};
export const GATE: Record<string, string> = { prepare: "o Bato está preparando a pasta", check: "o Bato está conferindo a entrega", deliver: "o Bato está rodando as validações", merge: "o Bato está fazendo o merge" };
export const DECISION: Record<string, string> = { start: "começou", take: "recolheu o bastão", assign: "devolveu a um agente" };
export const MODE: Record<string, string> = { human_approval: "Eu aprovo todo merge", guardian_escalates: "O Guardião escolhe o que eu aprovo", autonomous: "O Guardião decide sozinho" };
export const DOC: Record<string, string> = { project: "Projeto", preferences: "Preferências", rule: "Regra", decision: "Decisão", module: "Módulo", lesson: "Lição", playbook: "Playbook" };
export const time = (at: number): string => new Date(at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
export const lines = (s: string): string[] => s.split("\n").map((x) => x.trim()).filter(Boolean);

/** The rules answer in English, because the agents read them too. These are the refusals a person can meet. */
const REFUSALS: [RegExp, (...m: string[]) => string][] = [
  [/^(\S+) cannot start: (.+)$/, (id, why) => `${id} ainda não pode começar: ${why!.split(", ").map((w) => OBSTACLE[w] ?? w).join(", ")}.`],
  [/at least one expected area/, () => "Informe pelo menos uma área prevista."],
  [/objective and at least one criterion/, () => "Informe o objetivo e pelo menos um critério de aceite."],
  [/^Not a path inside the repository: (.*)$/, (p) => `Este caminho não fica dentro do repositório: ${p}`],
  [/one-line summary/, () => "Informe um resumo de uma linha."],
  [/already ended$/, () => "Esta task já terminou."],
  [/is not a draft$/, () => "Esta task já foi confirmada."],
  [/already answered$/, () => "Este pedido já foi respondido."],
  [/already decided$/, () => "Esta proposta já foi decidida."],
  [/not found$/, () => "Não encontrado. Talvez já tenha sido removido."],
  [/CHECK constraint failed/, () => "Um dos valores não é permitido."],
];
export function refusal(message: string): string {
  for (const [pattern, text] of REFUSALS) {
    const m = pattern.exec(message);
    if (m) return text(...m.slice(1));
  }
  return message;
}
