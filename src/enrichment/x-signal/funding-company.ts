import { ConcreteCompanyResolver } from './ConcreteCompanyResolver';
import type { ResolvedCompany, Tweet } from './XSignalSource';

function domain(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); }
  catch { return undefined; }
}

export function isAuthorWebsite(url: string, authorUrl?: string): boolean {
  const hostname = domain(url);
  return Boolean(hostname && hostname === domain(authorUrl));
}

/** Third-party posts supply evidence about a company, not the author's contacts. */
export async function resolveFundingCompany(
  tweet: Tweet, thirdParty: boolean, targetName: string | null,
): Promise<ResolvedCompany | null> {
  if (!thirdParty) {
    return new ConcreteCompanyResolver().resolve(
      tweet.authorHandle, tweet.text, tweet.authorProfileUrl,
    );
  }

  const handle = /investing\s+in\s+(@[A-Za-z0-9_]{1,15})(?![\w])/i.exec(tweet.text)?.[1]
    ?? /^\s*(@[A-Za-z0-9_]{1,15})(?![\w])\s+(?:raises|raised|closes|closed|secures|secured|announces|announced|completes|completed)\b/i.exec(tweet.text)?.[1];
  const name = targetName?.replace(/^@/, '').trim() || handle?.slice(1);
  if (!name || handle?.toLowerCase() === tweet.authorHandle.toLowerCase()) return null;

  const mentioned = tweet.mentionedUsers?.find((user) =>
    user.handle.toLowerCase() === handle?.toLowerCase());
  const profileUrl = mentioned?.profileUrl;
  const companyDomain = domain(profileUrl);
  // A named company without its own profile URL remains a useful source-only lead.
  // Never substitute a fund website, fund article, or unrelated link from the post.
  const websiteUrl = companyDomain && !isAuthorWebsite(profileUrl!, tweet.authorProfileUrl) ? profileUrl! : null;
  return { name, xHandle: handle, websiteUrl };
}
