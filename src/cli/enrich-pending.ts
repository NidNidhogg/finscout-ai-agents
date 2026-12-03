/**
 * Module A — Pending queue enrichment pass.
 * Selects all `pending` queue items, runs Firecrawl deep-crawl on those with a
 * websiteUrl, merges extracted signals into profile_json, generates a system
 * ReviewAnnotation, and flips status to `reviewed`.
 *
 * No X API calls. No external ingestion. Strictly processes the local DB queue.
 *
 * Usage:
 *   npx ts-node src/cli/enrich-pending.ts
 *
 * Requires: FIRECRAWL_API_KEY, REVIEW_DB_PATH (optional)
 */

import 'dotenv/config';
import { openReviewDatabase } from '../review-queue/database';
import { FirecrawlFetcher } from '../enrichment/website/FirecrawlFetcher';
import { createWebsiteEnricher, WebsiteEnrichmentError } from '../enrichment/EnrichmentEngine';
import { EnrichedProfileSchema, ReviewAnnotationSchema } from '../schema/enrichedProfile';
import type { EnrichedProfile, ReviewAnnotation } from '../schema/enrichedProfile';
import { scoreProfile } from '../sales-factory/scoreProfile';
import type { IcpTier } from '../sales-factory/scoreProfile';
import { assertTaskBillingAllowed, getAIModel, getAIProvider } from '../config/ai-provider';
import { CodexClient, CodexError } from '../services/CodexClient';
import { buildFounderMarkdown, extractFounders } from '../enrichment/founders';

// ── Config ────────────────────────────────────────────────────────────────────

const DB_PATH = process.env['REVIEW_DB_PATH'] ?? 'data/review-queue.db';
const SYSTEM_REVIEWER = 'system:enrich-pending';
const PROVIDER = getAIProvider('founders');

// ── Types ─────────────────────────────────────────────────────────────────────

interface QueueRow {
  id: string;
  profile_json: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// 2-second inter-crawl delay keeps us within Firecrawl's concurrency limit during
// autonomous/cron runs. Applied only after a Firecrawl request was made (success or
// error) — pure skips (no URL, already crawled) don't consume Firecrawl capacity.
const CRAWL_THROTTLE_MS = 2_000;
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function hasSubstantiveSignals(profile: EnrichedProfile): boolean {
  return (
    profile.product.stackMentions.length > 0 ||
    profile.product.architectureTerms.length > 0
  );
}

function buildAutoAnnotation(
  profileId: string,
  profile: EnrichedProfile,
  crawled: boolean,
  crawlFailed: boolean,
  tier: Exclude<IcpTier, 'C'>,
  scoredReason: string,
): ReviewAnnotation {
  const now = new Date().toISOString();
  const hasStack = profile.product.stackMentions.length > 0;
  const hasArch = profile.product.architectureTerms.length > 0;
  const hasWebsite = Boolean(profile.company.websiteUrl);

  const missingEvidenceTypes: string[] = [];
  if (!hasStack) missingEvidenceTypes.push('missing_tech_stack');

  const adequate = missingEvidenceTypes.length === 0;

  const tierReasonParts: string[] = [scoredReason];
  if (crawled) tierReasonParts.push('Firecrawl deep-crawl completed');
  else if (crawlFailed) tierReasonParts.push('Firecrawl failed — signals from source metadata only');
  else if (!hasWebsite) tierReasonParts.push('No websiteUrl — source metadata signals only');
  else tierReasonParts.push('Previously crawled — signals carried forward');

  if (hasStack) tierReasonParts.push(`stack: ${profile.product.stackMentions.slice(0, 3).join(', ')}`);
  if (hasArch) tierReasonParts.push(`arch: ${profile.product.architectureTerms.slice(0, 3).join(', ')}`);

  return ReviewAnnotationSchema.parse({
    profileId,
    reviewedAt: now,
    reviewedBy: SYSTEM_REVIEWER,
    profileAdequate: adequate,
    missingEvidenceTypes,
    tier,
    tierReason: tierReasonParts.join(' · ') || 'Auto-enriched',
    crunchbaseCheck: { checked: false },
  });
}

function mergeEnrichment(
  profile: EnrichedProfile,
  enrichData: Awaited<ReturnType<ReturnType<typeof createWebsiteEnricher>['enrich']>>,
): EnrichedProfile {
  const maxFetchedAt = enrichData.pagesFetched.reduce(
    (max, p) => (p.fetchedAt > max ? p.fetchedAt : max),
    new Date(0),
  );

  return EnrichedProfileSchema.parse({
    ...profile,
    sources: {
      ...profile.sources,
      websiteCrawl: {
        lastFetched: maxFetchedAt.toISOString(),
        pagesCrawled: enrichData.pagesFetched.map((p) => p.url),
        fetcher: 'firecrawl',
      },
    },
    product: {
      ...profile.product,
      stackMentions: enrichData.extractedProduct.stackMentions,
      architectureTerms: [
        ...new Set([
          ...profile.product.architectureTerms,
          ...enrichData.extractedProduct.architectureTerms,
        ]),
      ],
    },
    rawContent: {
      ...profile.rawContent,
      websiteMarkdown: enrichData.websiteMarkdown,
    },
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  assertTaskBillingAllowed('founders', PROVIDER);
  const firecrawlApiKey = process.env['FIRECRAWL_API_KEY'];
  if (PROVIDER === 'gemini' && !firecrawlApiKey) {
    console.error('[enrich-pending] ERROR: FIRECRAWL_API_KEY is required.');
    process.exit(1);
  }
  // Optional — founder extraction is skipped gracefully when absent.
  const geminiApiKey = process.env['GEMINI_API_KEY'];

  if (PROVIDER === 'codex') {
    const model = getAIModel(PROVIDER, 'founders');
    await new CodexClient({ model: model === 'codex-default' ? undefined : model }).checkReady();
  }

  const db = openReviewDatabase(DB_PATH);
  const rows = db
    .prepare<[], QueueRow>(`SELECT id, profile_json FROM queue_items WHERE status IN ('pending', 'needs_retry')`)
    .all();

  if (rows.length === 0) {
    console.log('[enrich-pending] No pending items found. Queue is empty.');
    process.exit(0);
  }

  console.log(`[enrich-pending] ${rows.length} pending item(s) to process.\n`);

  const websiteEnricher = firecrawlApiKey
    ? createWebsiteEnricher({ pageFetcher: new FirecrawlFetcher({ apiKey: firecrawlApiKey }) })
    : undefined;

  const reviewStmt = db.prepare<[string, string, string, string], void>(
    `UPDATE queue_items
     SET profile_json = ?, status = 'reviewed', reviewed_at = ?, annotation_json = ?
     WHERE id = ?`,
  );

  const discardStmt = db.prepare<[string, string, string], void>(
    `UPDATE queue_items
     SET profile_json = ?, status = 'discarded', reviewed_at = ?
     WHERE id = ?`,
  );

  // Soft-fail: network/scraping errors go to quarantine, not permanent discard.
  const retryStmt = db.prepare<[string, string, string, string], void>(
    `UPDATE queue_items
     SET profile_json = ?, status = 'needs_retry', reviewed_at = ?, annotation_json = ?
     WHERE id = ?`,
  );

  let enriched = 0;
  let skippedCrawl = 0;
  let crawlFailed = 0;
  let reviewed = 0;
  let discarded = 0;
  let retried = 0;
  let itemIndex = 0;

  for (const row of rows) {
    itemIndex++;
    const profile = EnrichedProfileSchema.parse(JSON.parse(row.profile_json));
    const { name, xHandle, websiteUrl } = profile.company;
    const label = `${name} (${xHandle ?? row.id.slice(0, 8)})`;

    console.log(`[enrich-pending] Processing item ${itemIndex} of ${rows.length}: ${name}…`);
    process.stdout.write(`  → ${label.padEnd(36)}`);

    let finalProfile = profile;
    let crawled = false;
    let thisCrawlFailed = false;
    let crawlErrorMsg = '';

    if (!websiteUrl) {
      process.stdout.write('no websiteUrl — skipping crawl\n');
      skippedCrawl++;
    } else if (profile.sources.websiteCrawl?.lastFetched) {
      process.stdout.write(`previously crawled (${profile.sources.websiteCrawl.lastFetched.slice(0, 10)}) — carrying forward\n`);
      skippedCrawl++;
    } else {
      if (!websiteEnricher) throw new Error('FIRECRAWL_API_KEY is required to crawl an uncached website.');
      try {
        const enrichData = await websiteEnricher.enrich(websiteUrl);
        finalProfile = mergeEnrichment(profile, enrichData);
        crawled = true;

        const stack = finalProfile.product.stackMentions.join(', ') || '—';
        const arch = finalProfile.product.architectureTerms.slice(0, 4).join(', ') || '—';
        process.stdout.write(`crawled ${enrichData.pagesFetched.length} page(s)\n`);
        console.log(`    stack: ${stack}`);
        console.log(`    arch:  ${arch}`);
        enriched++;
      } catch (err) {
        crawlErrorMsg = err instanceof WebsiteEnrichmentError ? err.message : String(err);
        process.stdout.write(`crawl failed: ${crawlErrorMsg}\n`);
        thisCrawlFailed = true;
        crawlFailed++;
      }
    }

    // Extract founders from fresh or cached website evidence.
    // Authentication and quota errors preserve the item for a later run.
    if ((geminiApiKey || PROVIDER === 'codex') &&
        (crawled || finalProfile.team.founders.length === 0)) {
      const founderMd = buildFounderMarkdown(finalProfile.rawContent.websiteMarkdown);
      if (founderMd) {
        try {
          const founders = await extractFounders(founderMd, geminiApiKey, PROVIDER);
          if (founders.length > 0) {
            finalProfile = EnrichedProfileSchema.parse({
              ...finalProfile,
              team: { ...finalProfile.team, founders },
            });
            const names = founders
              .map((f) => `${f.name ?? f.xHandle ?? '?'}${f.role ? ` (${f.role})` : ''}`)
              .join(', ');
            console.log(`\n    founders: ${names}`);
          }
        } catch (error) {
          if (error instanceof CodexError) {
            // Retain successful crawling when subscription inference must be retried.
            db.prepare('UPDATE queue_items SET profile_json = ? WHERE id = ?')
              .run(JSON.stringify(finalProfile), row.id);
            throw error;
          }
          // Extraction failed — continue without founder data.
        }
      }
    }
    // Throttle: pause after every Firecrawl request before the next iteration.
    // Placed here — before any `continue` — so it runs regardless of which
    // circuit-breaker path the item takes.
    if (crawled || thisCrawlFailed) {
      await sleep(CRAWL_THROTTLE_MS);
    }

    const now = new Date().toISOString();

    // Circuit breaker: no extractable technical signals.
    // If the crawl failed (network/scraping error), quarantine for retry rather
    // than permanently discarding — the missing signals may be a crawl artifact.
    if (!hasSubstantiveSignals(finalProfile)) {
      if (thisCrawlFailed) {
        const errorAnnotation = JSON.stringify({ error: `Firecrawl failed — no signals extractable: ${crawlErrorMsg}` });
        db.transaction(() => {
          retryStmt.run(JSON.stringify(finalProfile), now, errorAnnotation, row.id);
        })();
        console.log(`    ⏳ crawl failed + no signals → needs_retry`);
        retried++;
      } else {
        db.transaction(() => {
          discardStmt.run(JSON.stringify(finalProfile), now, row.id);
        })();
        console.log(`    ⚡ no technical signals → discarded`);
        discarded++;
      }
      continue;
    }

    // ICP scoring hard stop: discard Tier C before reaching outreach queue
    const scored = scoreProfile(finalProfile);
    if (scored.tier === 'C') {
      db.transaction(() => {
        discardStmt.run(JSON.stringify(finalProfile), now, row.id);
      })();
      console.log(`    ⚡ Tier C → discarded (${scored.reason})`);
      discarded++;
      continue;
    }

    const annotation = buildAutoAnnotation(row.id, finalProfile, crawled, thisCrawlFailed, scored.tier, scored.reason);
    db.transaction(() => {
      reviewStmt.run(JSON.stringify(finalProfile), now, JSON.stringify(annotation), row.id);
    })();
    reviewed++;
  }

  console.log(`
[enrich-pending] Done.
  Crawled:        ${enriched}
  Skipped crawl:  ${skippedCrawl}
  Crawl errors:   ${crawlFailed}
  → reviewed:     ${reviewed}
  → needs_retry:  ${retried} (soft fail: crawl error + no signals)
  → discarded:    ${discarded} (hard fail: no signals / Tier C)`);
}

main().catch((err: unknown) => {
  console.error('[enrich-pending] Fatal:', err);
  process.exit(1);
});
