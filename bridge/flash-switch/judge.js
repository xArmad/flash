const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

/**
 * Judge controls for the Flash extension.
 *
 * Everything here is plain Node with injected side effects, so the host proof
 * can drive it without Cursor: the Quick Pick, the file writes, and the child
 * process are all replaceable.
 *
 * The state lives in the same file the goal hook reads
 * (`<flash>/bridge/state/goal-judge.json`), so a change here takes effect on the
 * very next judged turn. The file is resolved at call time from FLASH_ROOT so a
 * moved install keeps working.
 */

const JUDGES = {
  deepseek: { label: "DeepSeek", model: "deepseek-v4.1-flash", effort: "high" },
  qwen: { label: "Qwen4 (local)", model: "qwen4-35b-a3b-uncensored", effort: "xhigh" },
  claude: { label: "Claude Haiku", model: "claude-haiku-5-5", effort: "" },
};
/** Judges the engine routes (routed-ask). */
const ENGINE_JUDGES = ["deepseek", "qwen"];

/**
 * The picker's own name for a model id, from the snapshot the provider host
 * writes from the visible rows (`claude-accounts/claude-models.json` labels).
 * One source: when OpenCode renamed Flash 1017 to 1214, the picker changed and
 * a name typed here would not have. Falls back to the provider family.
 */
function modelLabel(modelId, { readFile = (p) => fs.readFileSync(p, "utf8") } = {}) {
  try {
    const snapshot = JSON.parse(readFile(modelListFile()));
    const name = snapshot?.labels?.[modelId];
    if (typeof name === "string" && name.trim()) return name.trim();
  } catch { /* no snapshot yet */ }
  return "";
}

function modelListFile() {
  const accounts = process.env.FLASH_CLAUDE_ACCOUNTS || path.join(flashRoot(), "bridge", "claude-accounts");
  return process.env.FLASH_CLAUDE_MODELS_SNAPSHOT || path.join(accounts, "claude-models.json");
}

function judgeLabel(judge, modelId, deps) {
  const j = JUDGES[judge] || JUDGES.claude;
  return modelLabel(modelId || j.model, deps) || j.label;
}
const EFFORTS = {
  low: "Fastest and cheapest; fine for clear-cut conditions.",
  high: "Provider default. Best balance for judging; recommended.",
  max: "Deepest reasoning; can spend the whole budget and return empty text.",
  xhigh: "Qwen4's default: deepest thinking the local row offers (its top level; no 'max').",
};
const EFFORT_ORDER = ["low", "high", "max"];
const EFFORT_ORDER_QWEN = ["low", "high", "xhigh"];

/**
 * The levels a judge accepts. Claude's differ per model, so they are the ones
 * Anthropic publishes for it, from the synced model list; a model that
 * publishes none, or is not listed, takes none.
 */
function effortLevels(judge, modelId, deps) {
  if (judge === "qwen") return EFFORT_ORDER_QWEN;
  if (judge === "deepseek") return EFFORT_ORDER;
  const { models } = modelSnapshot(deps);
  const levels = (Array.isArray(models) ? models : []).find((m) => m?.id === modelId)?.levels;
  return Array.isArray(levels) ? levels : [];
}

function flashRoot() {
  return process.env.FLASH_ROOT || path.resolve(__dirname, "..", "..");
}

function configFile() {
  return path.join(flashRoot(), "bridge", "state", "goal-judge.json");
}

/** The judge until one is chosen: DeepSeek when an OpenCode account is saved, else Claude. */
function defaultConfig() {
  const accounts = process.env.FLASH_GO_ROOT || path.join(flashRoot(), "bridge", "go-accounts");
  let saved = false;
  try { saved = fs.readdirSync(accounts).some((id) => fs.existsSync(path.join(accounts, id, "key.bin"))); } catch { /* none saved */ }
  const judge = saved ? "deepseek" : "claude";
  return { judge, model: JUDGES[judge].model, effort: JUDGES[judge].effort };
}

/** The one interpretation of a stored judge config; null when it names no known judge. */
function normalizeConfig(cfg) {
  const judge = String(cfg?.judge || "");
  if (!Object.prototype.hasOwnProperty.call(JUDGES, judge)) return null;
  return {
    judge,
    model: String(cfg.model || JUDGES[judge].model),
    effort: cfg.effort === undefined ? JUDGES[judge].effort : String(cfg.effort || ""),
  };
}

/** Read one stored judge config from `file` (the global file and a chat override use this). */
function readConfigFile(file, { readFile = (p) => fs.readFileSync(p, "utf8") } = {}) {
  let cfg = null;
  try { cfg = JSON.parse(readFile(file)); } catch { /* none chosen yet */ }
  return normalizeConfig(cfg);
}

/** The judge in use. The goal hook reads it through this too, so the picker cannot show another one. */
function readConfig({ readFile = (p) => fs.readFileSync(p, "utf8") } = {}) {
  return readConfigFile(configFile(), { readFile }) || defaultConfig();
}

function writeConfig(next) {
  const file = configFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const value = { judge: next.judge, model: next.model, effort: next.effort, at: new Date().toISOString() };
  // Renamed into place: the hook reads this file on every check.
  fs.writeFileSync(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(`${file}.new`, file);
  return value;
}

/** One line describing the judge, for a Quick Pick row or a toast. */
function summarize(cfg, deps) {
  return `${judgeLabel(cfg.judge, cfg.model, deps)} · ${cfg.model}${cfg.effort ? ` · ${cfg.effort}` : ""}`;
}

/** Could the goal hook use this answer? It needs a decision (goal.mjs parseVerdict), not just any text. */
function isVerdict(answer) {
  try {
    const verdict = JSON.parse(/\{[\s\S]*\}/.exec(answer)[0]);
    return typeof verdict.met === "boolean" || typeof verdict.impossible === "boolean";
  } catch {
    return false;
  }
}

/** Run the judge's own probe so the choice is proven, not assumed. */
function probe({ flashRoot: root = flashRoot(), exec = spawn, config = null } = {}) {
  return new Promise((resolve) => {
    const script = path.join(root, "bridge", "goal-ask.mjs");
    if (!fs.existsSync(script)) return resolve({ ok: false, why: `goal-ask.mjs not found at ${script}` });
    // Probe the judge that is CHOOSED, not a default: "Test the judge" must answer
    // for the provider, model and effort the owner picked, or it proves nothing.
    const chosen = config || readConfig();
    const args = [script];
    // Inside Cursor `process.execPath` is Cursor itself, which runs a script only
    // when told to. Node's warnings would hide the reason of a failure.
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_NO_WARNINGS: "1" };
    // deepseek and qwen both go through the engine's routed-ask (--deepseek is
    // the engine flag; the model id chooses the row).
    if (ENGINE_JUDGES.includes(chosen.judge)) args.push("--deepseek");
    if (chosen.judge === "qwen") args.push("--qwen");
    if (chosen.model) args.push("--model", String(chosen.model));
    if (chosen.effort) args.push("--effort", String(chosen.effort));
    let out = "";
    let err = "";
    const child = exec(process.execPath, args, { windowsHide: true, env });
    // goal-ask reads its prompt from stdin and exits 2 on an empty one, so a probe
    // with no input could never answer; that is what this used to do.
    try { child.stdin.end('Reply with one JSON object and nothing else: {"met": true, "impossible": false, "reason": "probe"}\n'); } catch { /* injected runner without stdin */ }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      resolve({ ok: false, why: "the probe timed out" });
    }, 120000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, why: e.message }); });
    child.on("close", () => {
      clearTimeout(timer);
      const answer = out.trim();
      const guard = /FLASH_NET_GUARD/.test(err);
      const why = guard
        ? "blocked by the network guard"
        : answer ? `it did not answer with a verdict: ${answer.slice(0, 120)}` : err.slice(0, 200);
      resolve({ ok: !guard && isVerdict(answer), answer: answer.slice(0, 120), why });
    });
  });
}

/**
 * The Quick Pick. Returns {action, config} so the caller can report exactly
 * what happened; nothing is written unless the owner picks a value.
 */
async function pickJudge(values = {}, options = {}) {
  const showQuickPick = options.showQuickPick;
  if (typeof showQuickPick !== "function") throw new Error("showQuickPick is required");
  const read = values.readConfig || readConfig;
  const cfg = read();
  // Injected by a proof; production reads the picker's own snapshot.
  const labels = values.readLabels ? { readFile: values.readLabels } : undefined;

  const levels = effortLevels(cfg.judge, cfg.model, labels);
  const rowModel = (judge) => (cfg.judge === judge ? cfg.model : JUDGES[judge].model);
  const items = [
    {
      action: "judge",
      value: "deepseek",
      label: `$(zap) ${judgeLabel("deepseek", rowModel("deepseek"), labels)}`,
      description: cfg.judge === "deepseek" ? "active" : "OpenCode accounts, rotates on its own",
      detail: "Routed exactly like a chat: same OpenCode accounts, cooldowns and hand-over. No Claude usage. Recommended.",
    },
    {
      action: "judge",
      value: "qwen",
      label: `$(chip) ${judgeLabel("qwen", rowModel("qwen"), labels)}`,
      description: cfg.judge === "qwen" ? "active" : "local Basalt server, free and private",
      detail: "The local Qwen4 35B A3B Uncensored row through the engine's routed-ask (127.0.0.1:8081): no account, no usage; the model must be loaded or loadable.",
    },
    {
      action: "judge",
      value: "claude",
      label: `$(sparkle) ${judgeLabel("claude", rowModel("claude"), labels)}`,
      description: cfg.judge === "claude" ? "active" : "counts against your Claude usage",
      detail: "Through Flash's transport. Fine when OpenCode rows are all busy.",
    },
    { action: "separator", label: "$(symbol-color) Reasoning effort", kind: -1 },
    ...(levels.length
      ? levels.map((level) => ({
          action: "effort",
          value: level,
          label: `${cfg.effort === level ? "$(check)" : "$(circle-outline)"} effort ${level}`,
          description: cfg.effort === level ? "active" : "",
          detail: cfg.judge === "claude" ? "" : EFFORTS[level],
        }))
      : [{ action: "separator", label: `$(circle-slash) ${cfg.model} publishes no effort levels`, description: "", kind: -1 }]),
    { action: "separator", label: "$(symbol-color) More", kind: -1 },
    {
      action: "model",
      label: "$(list-unordered) Change model…",
      description: cfg.model,
      detail: "Drop-down of every model the picker lists; the judge follows the model's family (Claude → Claude transport, local → Qwen, else DeepSeek route).",
    },
    { action: "probe", label: "$(beaker) Test the judge", detail: "Make one real call and report which row answered." },
    { action: "show", label: "$(info) Show current judge", description: summarize(cfg, labels) },
  ];

  const picked = await showQuickPick(items, {
    title: "Flash: Global goal judge",
    placeHolder: `Current: ${summarize(cfg, labels)}`,
  });
  if (!picked || picked.action === "separator") return { action: null, config: cfg };

  if (picked.action === "show") return { action: "show", config: cfg, says: summarize(cfg, labels) };
  if (picked.action === "probe") return { action: "probe", config: cfg };
  if (picked.action === "model") return { action: "model", config: cfg };

  const write = values.writeConfig || writeConfig;
  if (picked.action === "judge") {
    const defaults = JUDGES[picked.value];
    const next = write({ judge: picked.value, model: defaults.model, effort: defaults.effort });
    return { action: "judge", config: next, says: summarize(next, labels) };
  }
  if (picked.action === "effort") {
    const next = write({ ...cfg, effort: picked.value });
    return { action: "effort", config: next, says: summarize(next, labels) };
  }
  return { action: null, config: cfg };
}

/**
 * The model list snapshot the provider host writes (`claude-accounts/claude-models.json`):
 * `rows` (model id -> byok row hash, one per visible picker row) and `labels`
 * (model id -> the picker's display name), plus the Claude model list.
 */
function modelSnapshot({ readFile = (p) => fs.readFileSync(p, "utf8") } = {}) {
  try {
    const snap = JSON.parse(readFile(modelListFile()));
    return snap && typeof snap === "object" ? snap : {};
  } catch {
    return {};
  }
}

/**
 * Every model the picker lists: [{ id, label }], sorted by the picker's own
 * name (never a typed name, so a provider rename reaches this list too).
 */
function modelChoices(deps) {
  const snap = modelSnapshot(deps);
  const labels = snap.labels && typeof snap.labels === "object" ? snap.labels : {};
  const ids = new Set();
  for (const id of Object.keys(snap.rows || {})) ids.add(id);
  for (const id of Object.keys(labels)) ids.add(id);
  for (const m of Array.isArray(snap.models) ? snap.models : []) if (m && typeof m.id === "string") ids.add(m.id);
  const choices = [...ids].map((id) => ({
    id,
    label: (typeof labels[id] === "string" && labels[id].trim()) || id,
  }));
  choices.sort((a, b) => a.label.localeCompare(b.label, "en", { sensitivity: "base" }) || a.id.localeCompare(b.id));
  return choices;
}

/** The judge that can serve a model: Claude rows use the Claude transport, the local rows the engine route. */
function judgeFamily(modelId) {
  if (/^claude-/i.test(modelId)) return "claude";
  if (/^(qwen4|museglimmer)/i.test(String(modelId))) return "qwen";
  return "deepseek";
}

/** The effort a judge should carry: the stored one when this judge and model take it, else the judge's default. */
function effortFor(judge, current, modelId, deps) {
  return effortLevels(judge, modelId, deps).includes(String(current || "")) ? String(current) : JUDGES[judge].effort;
}

/**
 * The model dropdown of "Change model…": every model the picker lists, by its
 * display name (the id in the description), the current one checked. Returns
 * the picked model id, or "" when dismissed.
 */
async function pickModel(current, { showQuickPick, readLabels } = {}) {
  if (typeof showQuickPick !== "function") throw new Error("showQuickPick is required");
  const deps = readLabels ? { readFile: readLabels } : undefined;
  const choices = modelChoices(deps);
  // The current model stays selectable even if the snapshot has not listed it yet.
  if (current && !choices.some((c) => c.id === current)) choices.unshift({ id: current, label: current });
  const items = choices.map((c) => ({
    label: `${c.id === current ? "$(check)" : "$(circle-outline)"} ${c.label}`,
    description: c.id === current ? `${c.id} · active` : c.id,
    value: c.id,
  }));
  const picked = await showQuickPick(items, {
    title: "Flash: Global goal judge model",
    placeHolder: "Pick the model that judges goals (type to filter by name or id)",
    matchOnDescription: true,
  });
  return picked && typeof picked.value === "string" ? picked.value : "";
}

/** The config after picking a model: the model, the judge that can serve it, and an effort that fits that judge. */
function configForModel(cfg, modelId, deps) {
  const judge = judgeFamily(modelId);
  return { judge, model: modelId, effort: effortFor(judge, judge === cfg.judge ? cfg.effort : "", modelId, deps) };
}

/**
 * What `model <text>` changes. The text is the picker's name ("Opus 5.5") or an
 * id. A model another judge serves brings that judge, as in the picker; an id
 * nobody lists stays with the current judge. A level may follow the name
 * ("Opus 5.6 xhigh"); `refused` says why when that model does not take it.
 */
function modelRequest(cfg, text, deps) {
  const plain = (value) => String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = String(text || "").trim();
  const choices = modelChoices(deps);
  const find = (name) => choices.find((c) => plain(c.id) === plain(name) || plain(c.label) === plain(name));
  const withLevel = /^(.+?)[\s,]+(none|off|minimal|low|medium|high|xhigh|max)$/i.exec(wanted);
  let listed = find(wanted);
  let level = "";
  if (!listed && withLevel) {
    listed = find(withLevel[1]);
    if (listed) level = withLevel[2].toLowerCase();
  }
  const model = listed ? listed.id : wanted;
  const judge = listed || /^(claude-|qwen4|museglimmer)/i.test(model) ? judgeFamily(model) : cfg.judge;
  const refused = level ? effortRefusal(judge, model, level, deps) : "";
  const change = judge === cfg.judge ? { judge, model } : { judge, model, effort: effortFor(judge, "", model, deps) };
  if (level) change.effort = level;
  // Claude's levels differ per model: one the new model lacks must not stay stored.
  else if (judge === "claude" && judge === cfg.judge && cfg.effort) change.effort = effortFor(judge, cfg.effort, model, deps);
  return { change, listed: Boolean(listed), refused };
}

/** Why this judge and model cannot take `level`, or "" when they can. */
function effortRefusal(judge, modelId, level, deps) {
  const levels = effortLevels(judge, modelId, deps);
  if (levels.includes(level)) return "";
  return levels.length
    ? `effort must be one of: ${levels.join(", ")} (or empty for the provider default)`
    : `${modelId} publishes no effort levels, so it cannot be given one`;
}

/** The command body: pick, act, report. Never throws at the owner. */
async function judgeCommand(ui = {}, options = {}) {
  const showInformationMessage = ui.showInformationMessage || (() => Promise.resolve());
  const showWarningMessage = ui.showWarningMessage || (() => Promise.resolve());
  let choice;
  try {
    choice = await pickJudge({ readConfig: ui.readConfig, writeConfig: ui.writeConfig, readLabels: ui.readLabels }, { showQuickPick: ui.showQuickPick });
  } catch (error) {
    await showWarningMessage(`Flash could not open the judge picker: ${(error && error.message) || error}`);
    return { ok: false };
  }
  if (!choice || !choice.action) return { ok: true, changed: false };

  if (choice.action === "show") { await showInformationMessage(`Global goal judge: ${choice.says}`); return { ok: true, changed: false }; }
  if (choice.action === "model") {
    const id = await pickModel(choice.config.model, { showQuickPick: ui.showQuickPick, readLabels: ui.readLabels });
    if (!id) return { ok: true, changed: false };
    const write = ui.writeConfig || writeConfig;
    const next = write({ ...choice.config, ...configForModel(choice.config, id, ui.readLabels ? { readFile: ui.readLabels } : undefined) });
    await showInformationMessage(`Global goal judge: ${summarize(next)}. Takes effect on the next turn of every chat without its own judge.`);
    return { ok: true, changed: true, config: next };
  }
  if (choice.action === "probe") {
    const result = await probe({ ...options, config: choice.config });
    if (result.ok) await showInformationMessage(`The global goal judge works: ${summarize(choice.config)}`);
    else await showWarningMessage(`The global goal judge does not work: ${result.why}`);
    return { ok: result.ok, probe: result };
  }
  await showInformationMessage(`Global goal judge: ${choice.says}. Takes effect on the next turn of every chat without its own judge.`);
  return { ok: true, changed: true, config: choice.config };
}

module.exports = {
  JUDGES,
  EFFORTS,
  flashRoot,
  configFile,
  defaultConfig,
  readConfig,
  readConfigFile,
  normalizeConfig,
  writeConfig,
  modelLabel,
  summarize,
  probe,
  pickJudge,
  pickModel,
  modelChoices,
  judgeFamily,
  effortLevels,
  effortRefusal,
  modelRequest,
  judgeCommand,
};
