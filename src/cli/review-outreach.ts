/**
 * HITL Review CLI — Human-in-the-Loop review of drafted outreach emails.
 *
 * Presents every 'drafted' item sorted Tier A → B → C. For each:
 *   ✅  Approve & Send    → MockMailSender.send() → status 'sent'
 *   ✏️   Edit Draft        → code --wait or nano → re-render
 *   🔄  Regenerate        → incomplete draft returns to 'reviewed'
 *   🗑️   Reject / Discard  → status 'discarded'
 *   ⏭️   Skip for Now      → move to next item
 *
 * Usage:
 *   npx ts-node src/cli/review-outreach.ts
 *   EDITOR=vim npx ts-node src/cli/review-outreach.ts
 */

import 'dotenv/config';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { openReviewDatabase } from '../review-queue/database';
import type Database from 'better-sqlite3';
import { prompt } from 'enquirer';
import { EnrichedProfileSchema } from '../schema/enrichedProfile';
import type { ReviewAnnotation } from '../schema/enrichedProfile';
import { MockMailSender } from '../services/mail-sender';
import type { EmailDraft, IMailSender } from '../services/mail-sender';
import { lintDraft } from '../services/draft-linter';
import type { DraftLintResult, DraftViolation } from '../services/draft-linter';

// ── Config ─────────────────────────────────────────────────────────────────────

const DB_PATH = process.env['REVIEW_DB_PATH'] ?? 'data/review-queue.db';

// ── ANSI ───────────────────────────────────────────────────────────────────────

const A = {
  reset:   '\x1b[0m',
  bold:    '\x1b[1m',
  dim:     '\x1b[2m',
  red:     '\x1b[31m',
  green:   '\x1b[32m',
  yellow:  '\x1b[33m',
  cyan:    '\x1b[36m',
  white:   '\x1b[37m',
};

// ── Tier helpers ───────────────────────────────────────────────────────────────

function tierBadge(tier: string | null): string {
  if (tier === 'A') return `${A.bold}${A.red}[🔥 TIER A: MEGA HOT]${A.reset}`;
  if (tier === 'B') return `${A.bold}${A.yellow}[🟡 TIER B: WARM]${A.reset}`;
  if (tier === 'C') return `${A.white}[⚪ TIER C: COLD]${A.reset}`;
  return `${A.dim}[— UNTIERED]${A.reset}`;
}

// ── Types ──────────────────────────────────────────────────────────────────────

interface DraftedRow {
  id:              string;
  draft_run_id:    string | null;
  profile_json:    string;
  annotation_json: string | null;
  draft_subject:   string | null;
  draft_body:      string | null;
  draft_score:     number | null;
  draft_violations_json: string | null;
}

type CurrentDraftRow = Pick<DraftedRow, 'draft_run_id' | 'draft_subject' | 'draft_body' | 'profile_json'> & {
  status: string;
};

interface DraftedItem {
  id:           string;
  draftRunId:   string | null;
  profile:      ReturnType<typeof EnrichedProfileSchema.parse>;
  profileJson:  string;
  tier:         string | null;
  tierReason:   string | null;
  draftSubject: string;
  draftBody:    string;
  lintScore:    number | null;
  lintViolations: DraftViolation[];
}

interface EditedDraft {
  subject: string;
  body: string;
  lint: DraftLintResult;
}

// ── Display ────────────────────────────────────────────────────────────────────

const RULE  = '═'.repeat(66);
const HRULE = '─'.repeat(66);
const LEGACY_SUBJECT_HINT = '(no draft — re-run generate-outreach)';
const LEGACY_BODY_HINT = '(no draft body — re-run generate-outreach to produce outreach copy for this lead)';

function approvalBlockReason(item: DraftedItem): string | undefined {
  if (!item.draftRunId) return 'No saved draft. Request regeneration first.';
  if (!draftText(item.draftSubject, LEGACY_SUBJECT_HINT).trim() ||
      !draftText(item.draftBody, LEGACY_BODY_HINT).trim()) {
    return 'Draft incomplete. Add a subject and body before approving, or request regeneration.';
  }
  return undefined;
}

function draftText(value: string | null, legacyHint: string): string {
  return value?.trim() === legacyHint ? '' : value ?? '';
}

function matchesDisplayedDraft(db: Database.Database, item: DraftedItem): boolean {
  const current = db.prepare<[string], CurrentDraftRow>(`
      SELECT qi.status, qi.profile_json, ar.id AS draft_run_id, ar.draft_subject, ar.draft_body
        FROM queue_items qi
        LEFT JOIN agent_runs ar ON ar.id = (
          SELECT id FROM agent_runs WHERE queue_item_id = qi.id
           ORDER BY started_at DESC, rowid DESC LIMIT 1
        )
       WHERE qi.id = ?
  `).get(item.id);
  return Boolean(current && current.status === 'drafted' && current.draft_run_id === item.draftRunId &&
    current.profile_json === item.profileJson &&
    draftText(current.draft_subject, LEGACY_SUBJECT_HINT) === item.draftSubject &&
    draftText(current.draft_body, LEGACY_BODY_HINT) === item.draftBody);
}

function requestRegenerationIfUnchanged(db: Database.Database, item: DraftedItem): boolean {
  if (!approvalBlockReason(item)) return false;
  // Hold the write reservation while checking the displayed version and changing state.
  return db.transaction(() => {
    if (!matchesDisplayedDraft(db, item)) return false;
    return db.prepare(`
      UPDATE queue_items
         SET status = 'reviewed', draft_score = NULL, draft_violations_json = NULL
       WHERE id = ? AND status = 'drafted'
    `).run(item.id).changes === 1;
  }).immediate();
}

function displayItem(item: DraftedItem, index: number, total: number): void {
  const { profile, tier, tierReason } = item;
  const draftSubject = draftText(item.draftSubject, LEGACY_SUBJECT_HINT);
  const draftBody = draftText(item.draftBody, LEGACY_BODY_HINT);
  const co = profile.company;

  // Derive a display anchor: verified handle if available, else bare domain.
  let contactAnchor: string | null = co.xHandle ?? null;
  if (!contactAnchor && co.websiteUrl) {
    try { contactAnchor = new URL(co.websiteUrl).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  }

  console.log(`\n${A.bold}${RULE}${A.reset}`);
  console.log(
    `  🏢  ${A.bold}${co.name}${A.reset}` +
    (co.xHandle ? `   ${A.dim}${co.xHandle}${A.reset}` : ''),
  );
  if (!co.xHandle && contactAnchor) {
    // No verified handle — surface domain as the primary contact anchor.
    console.log(`  ⚠️   ${A.yellow}No verified X handle${A.reset}  →  primary anchor: ${A.bold}${contactAnchor}${A.reset}`);
  }
  if (co.websiteUrl) {
    console.log(`  🌐  ${A.cyan}${co.websiteUrl}${A.reset}`);
  }
  console.log(`${A.bold}${RULE}${A.reset}`);
  console.log(`  🎯  ${tierBadge(tier)}`);
  if (tierReason) {
    // Word-wrap tierReason at ~58 chars so it stays inside the box
    const words = tierReason.split(' ');
    const wrapped: string[] = [];
    let line = '';
    for (const word of words) {
      if ((line + ' ' + word).trim().length > 58) {
        wrapped.push(line.trim());
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    if (line) wrapped.push(line.trim());
    wrapped.forEach((l, i) =>
      console.log(`  🪝  ${i === 0 ? '' : '     '}${A.dim}${l}${A.reset}`),
    );
  }
  console.log(HRULE);
  if (item.lintScore !== null) {
    const hasViolations = item.lintViolations.length > 0;
    const badge = item.lintScore < 0.7 ? A.red : hasViolations ? A.yellow : A.green;
    console.log(
      `  ${hasViolations ? '⚠️' : '✓'}   ${badge}LINT ${item.lintScore.toFixed(2)}${A.reset}  ` +
      (hasViolations
        ? item.lintViolations.map((v) => `${A.dim}${v.rule}${A.reset}`).join(' · ')
        : 'no violations'),
    );
  }
  const blocked = approvalBlockReason(item);
  if (blocked) console.log(`  ⚠️   ${A.yellow}${blocked}${A.reset}`);
  console.log(`  ✉️   ${A.bold}SUBJECT:${A.reset} ${A.cyan}${draftSubject.trim() ? draftSubject : '(missing subject)'}${A.reset}`);
  console.log(HRULE);
  (draftBody.trim() ? draftBody : '(missing body)').split('\n').forEach((line) => {
    console.log(`  ${line}`);
  });
  console.log(`${A.bold}${RULE}${A.reset}`);
  console.log(`  ${A.dim}Item ${index + 1} of ${total}${A.reset}`);
}

// ── Editor ─────────────────────────────────────────────────────────────────────

function readEditedDraft(item: DraftedItem): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'finscout-draft-'));
  const tmpFile = path.join(directory, 'draft.txt');
  try {
    fs.writeFileSync(
      tmpFile,
      `SUBJECT: ${item.draftSubject}\n\n${item.draftBody}`,
      { encoding: 'utf-8', mode: 0o600, flag: 'wx' },
    );

    // Try VS Code first (--wait blocks until the tab is closed), fall back to nano.
    let result: ReturnType<typeof spawnSync>;
    try {
      console.log(`\n  Opening ${A.bold}VS Code${A.reset}…  (save and close the tab to apply)\n`);
      result = spawnSync('code', ['--wait', tmpFile], { stdio: 'inherit' });
      if (result.error) throw result.error;
    } catch {
      console.log(`\n  VS Code unavailable — opening ${A.bold}nano${A.reset}…  (Ctrl+X to save and exit)\n`);
      result = spawnSync('nano', [tmpFile], { stdio: 'inherit' });
    }
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error('Editor exited before completing; changes were not saved.');
    }
    return fs.readFileSync(tmpFile, 'utf-8');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function runEditor(db: Database.Database, item: DraftedItem): EditedDraft | null {
  const updated = readEditedDraft(item);

  const lines = updated.split('\n');
  const subjectIdx = lines.findIndex((l) => l.toLowerCase().startsWith('subject:'));
  const subjectLine = subjectIdx >= 0 ? lines[subjectIdx] : null;
  const newSubject = draftText(
    subjectLine
      ? subjectLine.replace(/^subject:\s*/i, '').trim()
      : item.draftSubject,
    LEGACY_SUBJECT_HINT,
  );
  const newBody = draftText(
    (subjectIdx >= 0 ? lines.slice(subjectIdx + 1) : lines)
      .join('\n')
      .replace(/^\n+/, '')
      .trim(),
    LEGACY_BODY_HINT,
  );

  const lint = lintDraft({ subject: newSubject, body: newBody }, item.profile);
  const saved = db.transaction(() => {
    if (!matchesDisplayedDraft(db, item)) return false;
    const text = db.prepare(`
      UPDATE agent_runs SET draft_subject = ?, draft_body = ?
       WHERE id = ? AND queue_item_id = ?
    `).run(newSubject, newBody, item.draftRunId, item.id);
    if (text.changes !== 1) throw new Error('The saved draft is no longer available. Reopen review.');
    const metadata = db.prepare(`
      UPDATE queue_items SET draft_score = ?, draft_violations_json = ?
       WHERE id = ? AND status = 'drafted'
    `).run(lint.score, JSON.stringify(lint.violations), item.id);
    if (metadata.changes !== 1) throw new Error('The draft is no longer available for review.');
    return true;
  }).immediate();

  return saved ? { subject: newSubject, body: newBody, lint } : null;
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function reviewOutreach(
  db: Database.Database, sender: IMailSender = new MockMailSender(),
): Promise<void> {

  // Fetch all drafted items, joining their latest agent_run for the draft text.
  // Sort: Tier A → B → C → untiered, then freshest first within each tier.
  // Items backed by an agent_run (have draft text) surface before draft-less ones.
  const rows = db
    .prepare<[], DraftedRow>(`
      SELECT qi.id,
             ar.id AS draft_run_id,
             qi.profile_json,
             qi.annotation_json,
             ar.draft_subject,
             ar.draft_body,
             qi.draft_score,
             qi.draft_violations_json
        FROM queue_items qi
        LEFT JOIN agent_runs ar
               ON ar.id = (
                    SELECT id FROM agent_runs
                     WHERE queue_item_id = qi.id
                     ORDER BY started_at DESC, rowid DESC LIMIT 1
                  )
       WHERE qi.status = 'drafted'
       ORDER BY
         CASE json_extract(qi.annotation_json, '$.tier')
           WHEN 'A' THEN 0
           WHEN 'B' THEN 1
           WHEN 'C' THEN 2
           ELSE 3
         END ASC,
         (qi.draft_score IS NULL OR qi.draft_score >= 0.7) ASC,
         qi.draft_score ASC,
         (ar.draft_subject IS NOT NULL) DESC,
         qi.enqueued_at DESC
    `)
    .all();

  if (rows.length === 0) {
    console.log('[review-outreach] No drafted items found. Run generate-outreach.ts (or inject-checker.ts) first.');
    return;
  }

  // Parse and sort Tier A → B → C → untiered
  const items: DraftedItem[] = rows
    .map((row): DraftedItem => {
      const profile = EnrichedProfileSchema.parse(JSON.parse(row.profile_json));
      let tier: string | null = null;
      let tierReason: string | null = null;
      if (row.annotation_json) {
        const ann = JSON.parse(row.annotation_json) as Partial<ReviewAnnotation>;
        tier = ann.tier ?? null;
        tierReason = ann.tierReason ?? null;
      }
      return {
        id:           row.id,
        draftRunId:   row.draft_run_id,
        profile,
        profileJson:  row.profile_json,
        tier,
        tierReason,
        draftSubject: draftText(row.draft_subject, LEGACY_SUBJECT_HINT),
        draftBody:    draftText(row.draft_body, LEGACY_BODY_HINT),
        lintScore:    row.draft_score,
        lintViolations: row.draft_violations_json
          ? (JSON.parse(row.draft_violations_json) as DraftViolation[])
          : [],
      };
    });

  // Summary header
  const tierCounts = { A: 0, B: 0, C: 0, other: 0 };
  for (const item of items) {
    if (item.tier === 'A') tierCounts.A++;
    else if (item.tier === 'B') tierCounts.B++;
    else if (item.tier === 'C') tierCounts.C++;
    else tierCounts.other++;
  }

  console.log(`\n${A.bold}  iDECP OUTREACH — HITL REVIEW${A.reset}`);
  console.log(
    `  ${items.length} drafted  ·  ` +
    `${A.bold}${A.red}A: ${tierCounts.A}${A.reset}  ` +
    `${A.bold}${A.yellow}B: ${tierCounts.B}${A.reset}  ` +
    `${A.white}C: ${tierCounts.C}${A.reset}` +
    (tierCounts.other > 0 ? `  untiered: ${tierCounts.other}` : ''),
  );

  let sent = 0;
  let discarded = 0;
  let skipped = 0;
  let regenerated = 0;

  for (let i = 0; i < items.length; i++) {
    let item = items[i]!;

    // Inner loop so Edit re-renders without advancing to the next item
    while (true) {
      console.clear();
      displayItem(item, i, items.length);
      const approvalBlock = approvalBlockReason(item);

      let action: string;
      try {
        const result = await prompt<{ action: string }>({
          type: 'select',
          name: 'action',
          message: 'Action:',
          choices: [
            { name: 'send',    message: '✅  Approve & Send', disabled: approvalBlock ?? false },
            { name: 'edit',    message: '✏️   Edit Draft', disabled: !item.draftRunId },
            ...(approvalBlock ? [{ name: 'regenerate', message: '🔄 Request Regeneration' }] : []),
            { name: 'discard', message: '🗑️   Reject / Discard' },
            { name: 'skip',    message: '⏭️   Skip for Now' },
          ],
        });
        action = result.action;
      } catch {
        // Ctrl+C / Escape — exit gracefully
        console.log('\n[review-outreach] Session interrupted.');
        console.log(`[review-outreach] ${sent} sent · ${discarded} discarded · ${skipped} skipped · ${regenerated} queued for regeneration.`);
        return;
      }

      if (action === 'send') {
        if (approvalBlock) {
          console.log(`[review-outreach] Approval blocked: ${approvalBlock}`);
          continue;
        }
        const draft: EmailDraft = {
          profileId:       item.id,
          companyName:     item.profile.company.name,
          xHandle:         item.profile.company.xHandle ?? null,
          subject:         item.draftSubject,
          body:            item.draftBody,
          budgetExhausted: false,
        };

        console.log();
        const success = await sender.send(draft, item.profile);

        if (success) {
          // Guard against double-send: only update if still drafted
          db.prepare(
            `UPDATE queue_items SET status = 'sent' WHERE id = ? AND status = 'drafted'`,
          ).run(item.id);
          console.log(
            `\n  ${A.bold}${A.green}✓${A.reset} ${A.bold}${item.profile.company.name}${A.reset} ` +
            `marked as ${A.bold}${A.green}sent${A.reset}.`,
          );
          sent++;
        }
        break;
      }

      if (action === 'edit') {
        if (!item.draftRunId) {
          console.log('[review-outreach] No saved draft to edit. Request regeneration first.');
          continue;
        }
        const updated = runEditor(db, item);
        if (!updated) {
          skipped++;
          console.log('[review-outreach] Draft changed. Edits were not saved; reopen review to see the current version.');
          break;
        }
        item = {
          ...item, draftSubject: updated.subject, draftBody: updated.body,
          lintScore: updated.lint.score, lintViolations: updated.lint.violations,
        };
        // `continue` re-enters the while loop → re-renders with updated draft
        continue;
      }

      if (action === 'regenerate') {
        if (requestRegenerationIfUnchanged(db, item)) {
          regenerated++;
          console.log('[review-outreach] Queued for regeneration. Run generate-outreach.ts to create a new draft.');
        } else {
          skipped++;
          console.log('[review-outreach] Regeneration skipped. Reopen review to see the current draft.');
        }
        break;
      }

      if (action === 'discard') {
        db.prepare(`UPDATE queue_items SET status = 'discarded' WHERE id = ?`).run(item.id);
        console.log(
          `\n  ${A.dim}✗ ${item.profile.company.name} → discarded${A.reset}`,
        );
        discarded++;
        break;
      }

      // skip
      skipped++;
      break;
    }
  }

  console.log(
    `\n[review-outreach] Session complete: ` +
    `${A.bold}${A.green}${sent} sent${A.reset} · ` +
    `${A.dim}${discarded} discarded${A.reset} · ` +
    `${skipped} skipped · ${regenerated} queued for regeneration.`,
  );
}

async function main(): Promise<void> {
  const db = openReviewDatabase(DB_PATH);
  try {
    await reviewOutreach(db);
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('[review-outreach] Fatal:', err);
    process.exit(1);
  });
}
