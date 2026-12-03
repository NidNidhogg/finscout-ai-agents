import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';
import { assertTaskBillingAllowed, getAIModel, getAIProvider } from '../config/ai-provider';
import type { AIProvider } from '../config/ai-provider';
import { CodexClient } from '../services/CodexClient';

const FOUNDER_MARKDOWN_CAP = 8_000;

interface FounderSignal {
  name?: string;
  role?: string;
  xHandle?: string;
  linkedinUrl?: string;
  githubUrl?: string;
  bioSnippet?: string;
  isFoundingEngineer?: boolean;
}

// Prioritise pages that are likely to name founders.
const TEAM_PAGE_RE = /\/(about|team|founders?|people|leadership|crew)\b/i;

// Concatenate markdown from crawled pages up to FOUNDER_MARKDOWN_CAP chars,
// with team/about pages sorted first to maximise signal density.
export function buildFounderMarkdown(websiteMarkdown: Record<string, string>): string {
  const entries = Object.entries(websiteMarkdown).sort(([a], [b]) => {
    return (TEAM_PAGE_RE.test(a) ? 0 : 1) - (TEAM_PAGE_RE.test(b) ? 0 : 1);
  });
  let combined = '';
  for (const [url, md] of entries) {
    const chunk = `\n\n[Page: ${url}]\n${md}`;
    const remaining = FOUNDER_MARKDOWN_CAP - combined.length;
    if (remaining <= 100) break;
    combined += chunk.length <= remaining ? chunk : chunk.slice(0, remaining);
  }
  return combined.trim();
}

function isValidUrl(s: unknown): s is string {
  if (typeof s !== 'string' || !s) return false;
  try { new URL(s); return true; } catch { return false; }
}

// GitHub profile URLs have exactly one non-empty path segment (/username).
// Repo URLs (/org/repo) have two — we reject those to avoid noise.
function isGithubProfileUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!u.hostname.includes('github.com')) return false;
    return u.pathname.split('/').filter(Boolean).length === 1;
  } catch { return false; }
}

function normaliseFounder(f: Record<string, unknown>): FounderSignal {
  const out: FounderSignal = {};
  if (typeof f['name'] === 'string' && f['name'])       out.name       = f['name'];
  if (typeof f['role'] === 'string' && f['role'])       out.role       = f['role'];
  // xHandle must start with @ — if the LLM omitted it, ignore.
  if (typeof f['xHandle'] === 'string' && f['xHandle'].startsWith('@'))
                                                         out.xHandle    = f['xHandle'];
  if (isValidUrl(f['linkedinUrl']) && String(f['linkedinUrl']).includes('linkedin.com'))
                                                         out.linkedinUrl = String(f['linkedinUrl']);
  if (isValidUrl(f['githubUrl']) && isGithubProfileUrl(String(f['githubUrl'])))
                                                         out.githubUrl  = String(f['githubUrl']);
  if (typeof f['bioSnippet'] === 'string' && f['bioSnippet'])
                                                         out.bioSnippet = f['bioSnippet'];
  if (typeof f['isFoundingEngineer'] === 'boolean')      out.isFoundingEngineer = f['isFoundingEngineer'];
  return out;
}

// Extraction uses structured output and keeps source-backed contact details.
// The caller handles authentication errors and optional extraction failures.
export async function extractFounders(
  markdown: string,
  geminiApiKey: string | undefined,
  provider: AIProvider = getAIProvider('founders'),
): Promise<FounderSignal[]> {
  assertTaskBillingAllowed('founders', provider);
  if (!markdown) return [];
  const model = getAIModel(provider, 'founders');

  const generate = (prompt: string) =>
    new GoogleGenAI({ apiKey: geminiApiKey }).models.generateContent({
      model,
      contents: prompt,
      config: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            founders: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name:               { type: Type.STRING },
                  role:               { type: Type.STRING },
                  xHandle:            { type: Type.STRING },
                  linkedinUrl:        { type: Type.STRING },
                  githubUrl:          { type: Type.STRING },
                  bioSnippet:         { type: Type.STRING },
                  isFoundingEngineer: { type: Type.BOOLEAN },
                },
              },
            },
          },
          required: ['founders'],
        },
      },
    });

  const prompt = `Extract founder and C-suite leadership signals from the website markdown below.

INVARIANT RULES — violation corrupts the sales pipeline:
1. Only extract names, handles, and URLs that appear VERBATIM in the markdown.
2. Do NOT infer, guess, or derive any value from company names, domain names, or surrounding context.
3. Do NOT hallucinate. If you are not certain a value is literally present, set that field to an empty string.
4. Only include people with a clear founding or C-suite role: CEO, CTO, CPO, co-founder, founding engineer. Exclude advisors, investors, and board members.
5. xHandle: must start with @. Only include if the @ handle appears literally in the text.
6. linkedinUrl: full https://linkedin.com/in/... URL only. Only if literally present.
7. githubUrl: full https://github.com/<username> profile URL only (not a repo). Only if literally present.
8. If no qualifying founder or C-suite executive is clearly identified, return {"founders": []}.

MARKDOWN:
${markdown}`;

  let value: unknown;
  if (provider === 'codex') {
    const schema = z.object({ founders: z.array(z.object({
      name: z.string(), role: z.string(), xHandle: z.string(),
      linkedinUrl: z.string(), githubUrl: z.string(), bioSnippet: z.string(),
      isFoundingEngineer: z.boolean(),
    })) });
    const result = await new CodexClient({
      model: model === 'codex-default' ? undefined : model,
    }).generate(prompt + '\nUse no native CLI tools.', z.toJSONSchema(schema));
    value = schema.parse(result.value);
    console.log('[founders] Codex · ChatGPT subscription · ' +
      result.inputTokens + '+' + result.outputTokens + ' tokens');
  } else {
    const result = await generate(prompt);
    value = JSON.parse(result.text ?? '{}');
  }
  const raw = z.object({ founders: z.array(z.unknown()).default([]) }).parse(value);

  return raw.founders
    .filter((f): f is Record<string, unknown> => typeof f === 'object' && f !== null)
    .map(normaliseFounder)
    .map((founder) => {
      for (const key of ['name', 'role', 'xHandle', 'linkedinUrl', 'githubUrl', 'bioSnippet'] as const) {
        const value = founder[key];
        if (value && !markdown.includes(value)) delete founder[key];
      }
      return founder;
    })
    .filter((f) => Boolean(f.name ?? f.xHandle ?? f.linkedinUrl ?? f.githubUrl));
}
