import type Database from 'better-sqlite3';
import { estimateCostUsd } from '../config/model-pricing';

/** Cumulative measured values, saved atomically with the conversation checkpoint. */
export interface UsageCheckpoint {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  responses: number;
  missingInput: number;
  missingOutput: number;
  missingCost: number;
  legacy: boolean;
}

export interface UsageRow {
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  cost_usd_known: number;
  usage_json: string | null;
}

export function emptyUsage(): UsageCheckpoint {
  return { inputTokens: null, outputTokens: null, costUsd: null, responses: 0,
    missingInput: 0, missingOutput: 0, missingCost: 0, legacy: false };
}

export function restoreUsage(row: UsageRow): UsageCheckpoint {
  if (row.usage_json) return JSON.parse(row.usage_json) as UsageCheckpoint;
  // Old zero defaults cannot tell us whether a provider actually reported zero.
  return { ...emptyUsage(), legacy: true,
    inputTokens: row.input_tokens && row.input_tokens > 0 ? row.input_tokens : null,
    outputTokens: row.output_tokens && row.output_tokens > 0 ? row.output_tokens : null,
    costUsd: row.cost_usd_known && row.cost_usd && row.cost_usd > 0 ? row.cost_usd : null };
}

function measured(value: number | undefined): number | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function add(total: number | null, value: number | null): number | null {
  return value === null ? total : (total ?? 0) + value;
}

export function addResponseUsage(
  previous: UsageCheckpoint, model: string, subscription: boolean,
  input?: number, output?: number,
): UsageCheckpoint {
  const inputTokens = measured(input);
  const outputTokens = measured(output);
  const cost = !subscription && inputTokens !== null && outputTokens !== null
    ? estimateCostUsd(model, inputTokens, outputTokens) : null;
  return {
    ...previous,
    inputTokens: add(previous.inputTokens, inputTokens),
    outputTokens: add(previous.outputTokens, outputTokens),
    costUsd: add(previous.costUsd, cost),
    responses: previous.responses + 1,
    missingInput: previous.missingInput + Number(inputTokens === null),
    missingOutput: previous.missingOutput + Number(outputTokens === null),
    missingCost: previous.missingCost + Number(cost === null),
  };
}

export function formatUsageReport(db: Database.Database): string {
  const rows = db.prepare<[], UsageRow & { status: string }>(`
    SELECT input_tokens, output_tokens, cost_usd, cost_usd_known, usage_json, status FROM agent_runs
  `).iterate();
  const totals = emptyUsage();
  let legacy = 0;
  let runs = 0;
  const states: Record<string, number> = {};
  for (const row of rows) {
    runs++;
    const usage = restoreUsage(row);
    totals.inputTokens = add(totals.inputTokens, usage.inputTokens);
    totals.outputTokens = add(totals.outputTokens, usage.outputTokens);
    totals.costUsd = add(totals.costUsd, usage.costUsd);
    totals.responses += usage.responses;
    totals.missingInput += usage.missingInput;
    totals.missingOutput += usage.missingOutput;
    totals.missingCost += usage.missingCost;
    legacy += Number(usage.legacy);
    states[row.status] = (states[row.status] ?? 0) + 1;
  }
  return [
    'USAGE — all agent runs (including discarded and interrupted work)',
    `  Runs: ${runs}; recorded responses: ${totals.responses}; legacy aggregates: ${legacy}`,
    `  Run states: ${Object.entries(states).map(([state, count]) => state + '=' + count).join(', ') || 'none'}`,
    `  Measured tokens: ${totals.inputTokens ?? 'unknown'} input + ${totals.outputTokens ?? 'unknown'} output`,
    `  Known API cost estimate: ${totals.costUsd === null ? 'unknown' : '$' + totals.costUsd.toFixed(8)}`,
    `  Responses with unavailable metrics: input=${totals.missingInput}, output=${totals.missingOutput}, cost=${totals.missingCost}`,
    '  Values are recorded subtotals, not a billing total. Legacy zero defaults and unreported usage are unknown.',
  ].join('\n');
}
