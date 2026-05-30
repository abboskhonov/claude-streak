#!/usr/bin/env bun

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

type Options = {
  dirPath: string;
  weeks: number;
  json: boolean;
  models: boolean;
  projects: boolean;
  today: boolean;
};

type HourlyActivity = {
  hour: number;
  tokens: number;
  requests: number;
};

type TodayData = {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  requests: number;
  cost: number;
  models: ModelRow[];
  projects: ProjectRow[];
  hourly: HourlyActivity[];
};

type ProjectRow = {
  project: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  cost: number;
  requests: number;
};

type SummaryRow = {
  tasks: number;
  lifetimeTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheTokens: number;
  cost: number;
  peakTokens: number;
  longestTaskMs: number;
};

type DailyRow = {
  day: string;
  tokens: number;
  turns: number;
};

type DayActivity = {
  tokens: number;
  turns: number;
};

type ModelRow = {
  model: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  cost: number;
  turns: number;
};

type ClaudeRecord = {
  type: string;
  timestamp: string;
  uuid?: string;
  parentUuid?: string;
  sessionId?: string;
  cwd?: string;
  modelId?: string;
  message?: {
    role: string;
    model?: string;
    content?: unknown;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_creation?: {
        ephemeral_5m_input_tokens?: number;
        ephemeral_1h_input_tokens?: number;
      };
    };
  };
  toolUseResult?: {
    tool_use_id?: string;
    content?: unknown;
    is_error?: boolean;
  };
};

type Pricing = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

function normalizeModel(model: string): string {
  if (model.includes("opus")) return "claude-opus-4";
  if (model.includes("sonnet")) return "claude-sonnet-4";
  if (model.includes("haiku")) return "claude-3-5-haiku-20241022";
  return model;
}

const defaultPricing: Map<string, Pricing> = new Map([
  ["claude-opus-4", { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 }],
  ["claude-sonnet-4", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
  ["claude-3-5-haiku-20241022", { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 }],
  ["claude-3-haiku-20240307", { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 }],
]);

function computeCost(input: number, output: number, cacheRead: number, cacheWrite: number, model: string): number {
  const p = defaultPricing.get(normalizeModel(model));
  if (!p) return 0;
  const inputCost = (input / 1_000_000) * p.input;
  const outputCost = (output / 1_000_000) * p.output;
  const cacheReadCost = (cacheRead / 1_000_000) * p.cacheRead;
  const cacheWriteCost = (cacheWrite / 1_000_000) * p.cacheWrite;
  return inputCost + outputCost + cacheReadCost + cacheWriteCost;
}

const defaultDirPath = join(homedir(), ".claude", "projects");
const reset = "\u001b[0m";

function usage(): string {
  return `Usage: claude-streak [options]

Terminal usage profile generated from Claude Code session JSONL files.

Options:
  --dir <path>      Session directory path (default: ~/.claude/projects)
  --weeks <number>  Heatmap width in weeks, from 4 to 104 (default: 52)
  --today           Show today's activity breakdown
  --models          Show model usage breakdown
  --projects        Show project usage breakdown
  --json            Print computed data as JSON instead of the dashboard
  -h, --help        Show this help`;
}

function parseArgs(args: string[]): Options {
  const options: Options = {
    dirPath: defaultDirPath,
    weeks: 52,
    json: false,
    models: false,
    projects: false,
    today: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];

    if (argument === "-h" || argument === "--help") {
      console.log(usage());
      process.exit(0);
    }

    if (argument === "--json") {
      options.json = true;
      continue;
    }

    if (argument === "--models") {
      options.models = true;
      continue;
    }

    if (argument === "--projects") {
      options.projects = true;
      continue;
    }

    if (argument === "--today") {
      options.today = true;
      continue;
    }

    if (argument === "--dir" || argument === "--weeks") {
      const value = args[index + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for ${argument}`);
      }
      index += 1;

      if (argument === "--dir") {
        options.dirPath = value.replace(/^~(?=\/)/, homedir());
      } else {
        const weeks = Number.parseInt(value, 10);
        if (!Number.isInteger(weeks) || weeks < 4 || weeks > 104) {
          throw new Error("--weeks must be an integer between 4 and 104");
        }
        options.weeks = weeks;
      }
      continue;
    }

    throw new Error(`Unknown option: ${argument}`);
  }

  return options;
}

function localDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function startOfToday(): Date {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

function compactNumber(value: number): string {
  return new Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

function formatPath(path: string): string {
  return path.startsWith(`${homedir()}/`) ? path.replace(homedir(), "~") : path;
}

function computeStreaks(days: Set<string>): { current: number; longest: number } {
  let longest = 0;
  let run = 0;
  let previous: Date | undefined;

  for (const key of [...days].sort()) {
    const date = new Date(`${key}T00:00:00`);
    if (previous && addDays(previous, 1).getTime() === date.getTime()) {
      run += 1;
    } else {
      run = 1;
    }
    longest = Math.max(longest, run);
    previous = date;
  }

  let current = 0;
  let cursor = startOfToday();
  while (days.has(localDay(cursor))) {
    current += 1;
    cursor = addDays(cursor, -1);
  }

  return { current, longest };
}

function color(code: string, value: string): string {
  return `\u001b[${code}m${value}${reset}`;
}

function activityThresholds(activity: Map<string, DayActivity>): number[] {
  const nonzero = [...activity.values()]
    .map((value) => value.tokens)
    .filter((tokens) => tokens > 0)
    .sort((left, right) => left - right);

  if (nonzero.length === 0) return [0, 0, 0];
  const at = (quantile: number): number => nonzero[Math.floor((nonzero.length - 1) * quantile)] ?? 0;
  return [at(0.25), at(0.5), at(0.75)];
}

function activityLevel(activity: DayActivity | undefined, thresholds: number[]): number {
  if (!activity) return 0;
  if (activity.tokens <= 0) return 1;
  if (activity.tokens <= thresholds[0]) return 1;
  if (activity.tokens <= thresholds[1]) return 2;
  if (activity.tokens <= thresholds[2]) return 3;
  return 4;
}

function heatCell(level: number): string {
  const palette = ["38;5;238", "38;5;22", "38;5;28", "38;5;34", "38;5;40"];
  return color(palette[level], "■");
}

function renderHeatmap(activity: Map<string, DayActivity>, weeks: number): string[] {
  const today = startOfToday();
  const thisSunday = addDays(today, -today.getDay());
  const firstSunday = addDays(thisSunday, -(weeks - 1) * 7);
  const thresholds = activityThresholds(activity);
  const monthLine = Array.from({ length: weeks }, () => " ");
  let lastMonth = -1;

  for (let week = 0; week < weeks; week += 1) {
    const date = addDays(firstSunday, week * 7);
    if (date.getMonth() !== lastMonth) {
      const label = date.toLocaleString("en", { month: "short" });
      for (let offset = 0; offset < label.length && week + offset < monthLine.length; offset += 1) {
        monthLine[week + offset] = label[offset];
      }
      lastMonth = date.getMonth();
    }
  }

  const labels = ["   ", "Mon", "   ", "Wed", "   ", "Fri", "   "];
  const lines = [`      ${monthLine.join("")}`];
  for (let weekday = 0; weekday < 7; weekday += 1) {
    let row = `  ${labels[weekday]} `;
    for (let week = 0; week < weeks; week += 1) {
      const date = addDays(firstSunday, week * 7 + weekday);
      row += date > today ? " " : heatCell(activityLevel(activity.get(localDay(date)), thresholds));
    }
    lines.push(row);
  }

  const legend = [0, 1, 2, 3, 4].map((level) => heatCell(level)).join("");
  lines.push(`      Less ${legend} More`);
  return lines;
}

function findSessionFiles(dirPath: string): string[] {
  const files: string[] = [];
  if (!existsSync(dirPath)) return files;

  const projectEntries = readdirSync(dirPath, { withFileTypes: true });
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) continue;
    const projectPath = join(dirPath, projectEntry.name);
    const entries = readdirSync(projectPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(join(entry.parentPath, entry.name));
      } else if (entry.isDirectory()) {
        const nestedPath = join(projectPath, entry.name);
        const nestedEntries = readdirSync(nestedPath, { withFileTypes: true, recursive: true });
        for (const nested of nestedEntries) {
          if (nested.isFile() && nested.name.endsWith(".jsonl")) {
            files.push(join(nested.parentPath, nested.name));
          }
        }
      }
    }
  }

  return files;
}

function getProjectName(filePath: string, baseDir: string): string {
  const rel = relative(baseDir, filePath);
  const parts = rel.split("/");
  // parts[0] is the url-encoded project path
  if (parts[0]?.startsWith("-")) {
    return parts[0].replace(/^-/, "").replace(/-/g, "/");
  }
  return parts[0] ?? "unknown";
}

function loadData(dirPath: string): { summary: SummaryRow; daily: DailyRow[]; models: ModelRow[]; projects: ProjectRow[] } {
  const summary: SummaryRow = {
    tasks: 0,
    lifetimeTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheTokens: 0,
    cost: 0,
    peakTokens: 0,
    longestTaskMs: 0,
  };

  const activity = new Map<string, DayActivity>();
  const sessionIds = new Set<string>();
  let peakTokens = 0;
  let longestTaskMs = 0;

  const modelUsage = new Map<string, ModelRow>();
  const projectUsage = new Map<string, ProjectRow>();

  const files = findSessionFiles(dirPath);
  if (files.length === 0) {
    return { summary, daily: [], models: [], projects: [] };
  }

  for (const filePath of files) {
    const stats = statSync(filePath);
    if (stats.size === 0) continue;

    summary.tasks += 1;
    const sessionId = basename(filePath).replace(/\.jsonl$/, "");
    sessionIds.add(sessionId);

    let sessionTokens = 0;
    let sessionStartMs = 0;
    let sessionEndMs = 0;
    let currentProject = getProjectName(filePath, dirPath);

    const text = readFileSync(filePath, "utf-8");
    const lines = text.split("\n").filter((l) => l.trim());
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as ClaudeRecord;

        if (entry.type === "assistant" && entry.message) {
          const ts = entry.timestamp;
          const day = ts ? localDay(new Date(ts)) : localDay(new Date());
          const role = entry.message.role;
          const usage = entry.message.usage;
          const msgModel = entry.message.model || "unknown";

          if (entry.cwd) {
            currentProject = entry.cwd;
          }

          if (ts) {
            const t = new Date(ts).getTime();
            if (sessionStartMs === 0) sessionStartMs = t;
            if (t > sessionEndMs) sessionEndMs = t;
          }

          if (!activity.has(day)) {
            activity.set(day, { tokens: 0, turns: 0 });
          }
          const dayAct = activity.get(day)!;

          if (role === "assistant") {
            dayAct.turns += 1;
          }

          if (usage) {
            const input = usage.input_tokens ?? 0;
            const output = usage.output_tokens ?? 0;
            const cacheRead = usage.cache_read_input_tokens ?? 0;
            const cacheWrite =
              (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) +
              (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
            const total = input + output + cacheRead + cacheWrite;
            const cost = computeCost(input, output, cacheRead, cacheWrite, msgModel);

            summary.inputTokens += input;
            summary.outputTokens += output;
            summary.cacheTokens += cacheRead + cacheWrite;
            summary.lifetimeTokens += total;
            summary.cost += cost;
            dayAct.tokens += total;
            sessionTokens += total;

            if (!modelUsage.has(msgModel)) {
              modelUsage.set(msgModel, {
                model: msgModel,
                tokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheTokens: 0,
                cost: 0,
                turns: 0,
              });
            }
            const modelRow = modelUsage.get(msgModel)!;
            modelRow.tokens += total;
            modelRow.inputTokens += input;
            modelRow.outputTokens += output;
            modelRow.cacheTokens += cacheRead + cacheWrite;
            modelRow.cost += cost;
            if (role === "assistant") {
              modelRow.turns += 1;
            }

            if (!projectUsage.has(currentProject)) {
              projectUsage.set(currentProject, {
                project: currentProject,
                tokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheTokens: 0,
                cost: 0,
                requests: 0,
              });
            }
            const projectRow = projectUsage.get(currentProject)!;
            projectRow.tokens += total;
            projectRow.inputTokens += input;
            projectRow.outputTokens += output;
            projectRow.cacheTokens += cacheRead + cacheWrite;
            projectRow.cost += cost;
            if (role === "assistant") {
              projectRow.requests += 1;
            }
          }
        }
      } catch {
        // Skip malformed lines
      }
    }

    peakTokens = Math.max(peakTokens, sessionTokens);
    const taskMs = sessionEndMs - sessionStartMs;
    if (taskMs > 0) {
      longestTaskMs = Math.max(longestTaskMs, taskMs);
    }
  }

  summary.peakTokens = peakTokens;
  summary.longestTaskMs = longestTaskMs;

  const daily = [...activity.entries()]
    .map(([day, data]) => ({ day, tokens: data.tokens, turns: data.turns }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const models = [...modelUsage.values()]
    .sort((a, b) => b.tokens - a.tokens);

  const projects = [...projectUsage.values()]
    .sort((a, b) => b.tokens - a.tokens);

  return { summary, daily, models, projects };
}

function loadTodayData(dirPath: string): TodayData {
  const today = localDay(startOfToday());
  const todayData: TodayData = {
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
    requests: 0,
    cost: 0,
    models: [],
    projects: [],
    hourly: Array.from({ length: 24 }, (_, h) => ({ hour: h, tokens: 0, requests: 0 })),
  };

  const modelUsage = new Map<string, ModelRow>();
  const projectUsage = new Map<string, ProjectRow>();

  const files = findSessionFiles(dirPath);
  if (files.length === 0) return todayData;

  for (const filePath of files) {
    const stats = statSync(filePath);
    if (stats.size === 0) continue;

    let currentProject = getProjectName(filePath, dirPath);

    const text = readFileSync(filePath, "utf-8");
    const lines = text.split("\n").filter((l) => l.trim());
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as ClaudeRecord;

        if (entry.type === "assistant" && entry.message) {
          const ts = entry.timestamp;
          const day = ts ? localDay(new Date(ts)) : localDay(new Date());
          if (day !== today) continue;

          const role = entry.message.role;
          const usage = entry.message.usage;
          const msgModel = entry.message.model || "unknown";
          const hour = ts ? new Date(ts).getHours() : 0;

          if (entry.cwd) {
            currentProject = entry.cwd;
          }

          if (role === "assistant") {
            todayData.requests += 1;
            todayData.hourly[hour].requests += 1;
          }

          if (usage) {
            const input = usage.input_tokens ?? 0;
            const output = usage.output_tokens ?? 0;
            const cacheRead = usage.cache_read_input_tokens ?? 0;
            const cacheWrite =
              (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) +
              (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
            const total = input + output;
            const cost = computeCost(input, output, cacheRead, cacheWrite, msgModel);

            todayData.tokens += total;
            todayData.inputTokens += input;
            todayData.outputTokens += output;
            todayData.cacheTokens += cacheRead + cacheWrite;
            todayData.cost += cost;
            todayData.hourly[hour].tokens += total;

            if (!modelUsage.has(msgModel)) {
              modelUsage.set(msgModel, {
                model: msgModel,
                tokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheTokens: 0,
                cost: 0,
                turns: 0,
              });
            }
            const modelRow = modelUsage.get(msgModel)!;
            modelRow.tokens += total;
            modelRow.inputTokens += input;
            modelRow.outputTokens += output;
            modelRow.cacheTokens += cacheRead + cacheWrite;
            modelRow.cost += cost;
            if (role === "assistant") {
              modelRow.turns += 1;
            }

            if (!projectUsage.has(currentProject)) {
              projectUsage.set(currentProject, {
                project: currentProject,
                tokens: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheTokens: 0,
                cost: 0,
                requests: 0,
              });
            }
            const projectRow = projectUsage.get(currentProject)!;
            projectRow.tokens += total;
            projectRow.inputTokens += input;
            projectRow.outputTokens += output;
            projectRow.cacheTokens += cacheRead + cacheWrite;
            projectRow.cost += cost;
            if (role === "assistant") {
              projectRow.requests += 1;
            }
          }
        }
      } catch {
        // Skip malformed lines
      }
    }
  }

  todayData.models = [...modelUsage.values()].sort((a, b) => b.tokens - a.tokens);
  todayData.projects = [...projectUsage.values()].sort((a, b) => b.tokens - a.tokens);
  return todayData;
}

function renderToday(data: TodayData): string {
  const muted = (text: string) => color("38;5;245", text);
  const highlight = (text: string) => color("1;38;5;255", text);
  const label = (text: string) => color("38;5;250", text);

  const lines: string[] = [""];

  const dateStr = localDay(startOfToday());
  const inputStr = formatTokens(data.inputTokens);
  const outputStr = formatTokens(data.outputTokens);
  const cacheStr = formatTokens(data.cacheTokens);
  const tokensStr = formatTokens(data.tokens);
  const costStr = "$" + data.cost.toFixed(4);

  const wDate = Math.max(dateStr.length, "Date".length);
  const wInput = Math.max(inputStr.length, "Input".length);
  const wOutput = Math.max(outputStr.length, "Output".length);
  const wCache = Math.max(cacheStr.length, "Cache".length);
  const wTokens = Math.max(tokensStr.length, "Tokens".length);
  const wCost = Math.max(costStr.length, "Cost".length);

  const wh = [wDate, wInput, wOutput, wCache, wTokens, wCost];
  const hTop = "  ┌─" + wh.map((x) => "─".repeat(x)).join("─┬─") + "─┐";
  const hSep = "  ├─" + wh.map((x) => "─".repeat(x)).join("─┼─") + "─┤";
  const hBot = "  └─" + wh.map((x) => "─".repeat(x)).join("─┴─") + "─┘";

  const hDate = muted("Date".padEnd(wDate));
  const hInput = muted("Input".padEnd(wInput));
  const hOutput = muted("Output".padEnd(wOutput));
  const hCache = muted("Cache".padEnd(wCache));
  const hTokens = muted("Tokens".padEnd(wTokens));
  const hCost = muted("Cost".padEnd(wCost));
  const hRow = `  │ ${hDate} │ ${hInput} │ ${hOutput} │ ${hCache} │ ${hTokens} │ ${hCost} │`;

  const cDate = highlight(dateStr.padEnd(wDate));
  const cInput = highlight(inputStr.padEnd(wInput));
  const cOutput = highlight(outputStr.padEnd(wOutput));
  const cCache = highlight(cacheStr.padEnd(wCache));
  const cTokens = highlight(tokensStr.padEnd(wTokens));
  const cCost = color("38;5;81", costStr.padEnd(wCost));
  const cRow = `  │ ${cDate} │ ${cInput} │ ${cOutput} │ ${cCache} │ ${cTokens} │ ${cCost} │`;

  lines.push(hTop);
  lines.push(hRow);
  lines.push(hSep);
  lines.push(cRow);
  lines.push(hBot);
  lines.push("");

  if (data.projects.length > 0) {
    const projectNames = data.projects.map((p) => truncateModel(basename(p.project), 18));
    const inputStrs = data.projects.map((p) => formatTokens(p.inputTokens));
    const outputStrs = data.projects.map((p) => formatTokens(p.outputTokens));
    const cacheStrs = data.projects.map((p) => formatTokens(p.cacheTokens));
    const tokenStrs = data.projects.map((p) => formatTokens(p.tokens));
    const costStrs = data.projects.map((p) => "$" + p.cost.toFixed(4));

    const wProject = Math.max(...projectNames.map((s) => s.length), "Project".length);
    const wInput = Math.max(...inputStrs.map((s) => s.length), "Input".length);
    const wOutput = Math.max(...outputStrs.map((s) => s.length), "Output".length);
    const wCache = Math.max(...cacheStrs.map((s) => s.length), "Cache".length);
    const wTokens = Math.max(...tokenStrs.map((s) => s.length), "Tokens".length);
    const wCost = Math.max(...costStrs.map((s) => s.length), "Cost".length);

    const w = [wProject, wInput, wOutput, wCache, wTokens, wCost];
    const top = "  ┌─" + w.map((x) => "─".repeat(x)).join("─┬─") + "─┐";
    const sep = "  ├─" + w.map((x) => "─".repeat(x)).join("─┼─") + "─┤";
    const bot = "  └─" + w.map((x) => "─".repeat(x)).join("─┴─") + "─┘";

    const hProject = muted("Project".padEnd(wProject));
    const hInput = muted("Input".padStart(wInput));
    const hOutput = muted("Output".padStart(wOutput));
    const hCache = muted("Cache".padStart(wCache));
    const hTokens = muted("Tokens".padStart(wTokens));
    const hCost = muted("Cost".padStart(wCost));
    const headerRow = `  │ ${hProject} │ ${hInput} │ ${hOutput} │ ${hCache} │ ${hTokens} │ ${hCost} │`;

    lines.push(top);
    lines.push(headerRow);
    lines.push(sep);

    for (let i = 0; i < data.projects.length; i++) {
      const cProject = projectNames[i].padEnd(wProject);
      const cInput = highlight(inputStrs[i].padStart(wInput));
      const cOutput = highlight(outputStrs[i].padStart(wOutput));
      const cCache = highlight(cacheStrs[i].padStart(wCache));
      const cTokens = highlight(tokenStrs[i].padStart(wTokens));
      const cCost = color("38;5;81", costStrs[i].padStart(wCost));
      lines.push(`  │ ${cProject} │ ${cInput} │ ${cOutput} │ ${cCache} │ ${cTokens} │ ${cCost} │`);
    }

    lines.push(bot);
    lines.push("");
  }

  const activeHours = data.hourly.filter((h) => h.tokens > 0);
  const maxHourly = Math.max(...activeHours.map((h) => h.tokens), 1);
  const barLen = 20;

  lines.push(`  ${highlight("Active hours")}`);
  for (const h of activeHours) {
    const hourStr = String(h.hour).padStart(2, "0") + ":00";
    const barCount = Math.round((h.tokens / maxHourly) * barLen);
    const bar = "█".repeat(barCount).padEnd(barLen, "░");
    const tokens = formatTokens(h.tokens);
    lines.push(`  ${hourStr}  ${highlight(bar)}  ${tokens}`);
  }
  lines.push("");

  return lines.join("\n");
}

function formatTokens(value: number): string {
  if (value >= 1_000_000_000) return (value / 1_000_000_000).toFixed(2) + "B";
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + "M";
  if (value >= 1_000) return (value / 1_000).toFixed(1) + "K";
  return String(value);
}

function truncateModel(model: string, maxLen: number): string {
  if (model.length <= maxLen) return model;
  const keep = Math.floor((maxLen - 3) / 2);
  return model.slice(0, keep) + "..." + model.slice(-keep);
}

function renderProjects(projects: ProjectRow[]): string {
  const muted = (text: string) => color("38;5;245", text);
  const highlight = (text: string) => color("1;38;5;255", text);

  const lines: string[] = ["", `  ${highlight("Project usage")}`];

  const maxProjectLen = 32;
  const projectPad = maxProjectLen + 2;

  const tokenStrs = projects.map((p) => formatTokens(p.tokens));
  const reqStrs = projects.map((p) => String(p.requests));
  const costStrs = projects.map((p) => "$" + p.cost.toFixed(4));

  const tokensWidth = Math.max(...tokenStrs.map((s) => s.length), "Tokens".length);
  const reqsWidth = Math.max(...reqStrs.map((s) => s.length), "Requests".length);
  const costWidth = Math.max(...costStrs.map((s) => s.length), "Cost".length);

  const gap = 2;
  const totalWidth = projectPad + tokensWidth + gap + reqsWidth + gap + costWidth;

  const header = `  ${"Project".padEnd(projectPad)}${"Tokens".padStart(tokensWidth)}${"".padStart(gap)}${"Requests".padStart(reqsWidth)}${"".padStart(gap)}${"Cost".padStart(costWidth)}`;
  lines.push(muted(header));
  lines.push(muted(`  ${"─".repeat(totalWidth)}`));

  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const tokens = tokenStrs[i].padStart(tokensWidth);
    const reqs = reqStrs[i].padStart(reqsWidth);
    const cost = costStrs[i].padStart(costWidth);
    const projectName = truncateModel(basename(p.project), maxProjectLen);
    lines.push(
      `  ${projectName.padEnd(projectPad)}${highlight(tokens)}${"".padStart(gap)}${reqs}${"".padStart(gap)}${color("38;5;81", cost)}`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

function renderModels(models: ModelRow[]): string {
  const muted = (text: string) => color("38;5;245", text);
  const highlight = (text: string) => color("1;38;5;255", text);

  const lines: string[] = ["", `  ${highlight("Model usage")}`];

  const maxModelLen = 32;
  const modelPad = maxModelLen + 2;

  const tokenStrs = models.map((m) => formatTokens(m.tokens));
  const turnStrs = models.map((m) => String(m.turns));
  const costStrs = models.map((m) => "$" + m.cost.toFixed(4));

  const tokensWidth = Math.max(...tokenStrs.map((s) => s.length), "Tokens".length);
  const turnsWidth = Math.max(...turnStrs.map((s) => s.length), "Requests".length);
  const costWidth = Math.max(...costStrs.map((s) => s.length), "Cost".length);

  const gap = 2;
  const totalWidth = modelPad + tokensWidth + gap + turnsWidth + gap + costWidth;

  const header = `  ${"Model".padEnd(modelPad)}${"Tokens".padStart(tokensWidth)}${"".padStart(gap)}${"Requests".padStart(turnsWidth)}${"".padStart(gap)}${"Cost".padStart(costWidth)}`;
  lines.push(muted(header));
  lines.push(muted(`  ${"─".repeat(totalWidth)}`));

  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    const tokens = tokenStrs[i].padStart(tokensWidth);
    const turns = turnStrs[i].padStart(turnsWidth);
    const cost = costStrs[i].padStart(costWidth);
    const modelName = truncateModel(m.model, maxModelLen);
    lines.push(
      `  ${modelName.padEnd(modelPad)}${highlight(tokens)}${"".padStart(gap)}${turns}${"".padStart(gap)}${color("38;5;81", cost)}`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

function renderDashboard(options: Options, summary: SummaryRow, daily: DailyRow[]): string {
  const activeDays = new Set(daily.filter((day) => day.turns > 0).map((day) => day.day));
  const streaks = computeStreaks(activeDays);
  const activity = new Map(daily.map((day) => [day.day, { tokens: day.tokens, turns: day.turns }]));
  const today = startOfToday();
  const firstSunday = addDays(addDays(today, -today.getDay()), -(options.weeks - 1) * 7);
  const visibleDays = daily.filter((day) => day.day >= localDay(firstSunday) && day.day <= localDay(today));
  const visibleTokens = visibleDays.reduce((sum, day) => sum + day.tokens, 0);
  const visibleActiveDays = visibleDays.filter((day) => day.turns > 0).length;
  const muted = (text: string) => color("38;5;245", text);
  const highlight = (text: string) => color("1;38;5;255", text);
  const output = [
    "",
    `  ${highlight("claude activity")}  ${highlight(compactNumber(visibleTokens))} tokens / ${options.weeks} weeks  ${muted(formatPath(options.dirPath))}`,
    "",
    ...renderHeatmap(activity, options.weeks),
    `  ${visibleActiveDays} active days  ${muted("|")}  ${streaks.current} day streak  ${muted("|")}  ${streaks.longest} best  ${muted("|")}  ${compactNumber(summary.lifetimeTokens)} all-time  ${muted("|")}  $${summary.cost.toFixed(2)}`,
    "",
  ];

  return output.join("\n");
}

function main(): void {
  let options: Options;
  try {
    options = parseArgs(Bun.argv.slice(2));
  } catch (error) {
    console.error(`claude-streak: ${(error as Error).message}\n\n${usage()}`);
    process.exit(1);
  }

  if (!existsSync(options.dirPath)) {
    console.error(`claude-streak: directory not found: ${options.dirPath}`);
    process.exit(1);
  }

  const { summary, daily, models, projects } = loadData(options.dirPath);
  const streaks = computeStreaks(new Set(daily.filter((day) => day.turns > 0).map((day) => day.day)));

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          directory: options.dirPath,
          generatedAt: new Date().toISOString(),
          summary: { ...summary, currentStreak: streaks.current, longestStreak: streaks.longest },
          daily,
          models,
          projects,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (options.today) {
    const todayData = loadTodayData(options.dirPath);
    console.log(renderToday(todayData));
    return;
  }

  if (options.models) {
    console.log(renderModels(models));
    return;
  }

  if (options.projects) {
    console.log(renderProjects(projects));
    return;
  }

  console.log(renderDashboard(options, summary, daily));
}

main();
