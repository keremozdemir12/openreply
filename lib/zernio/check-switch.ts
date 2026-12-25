import { prisma } from '@/lib/db/client';
import { getRecentMediaComments, getUserMedia, type InstagramContext } from '@/lib/instagram/provider';

const COMPARE_POSTS = 3;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Read-only check before an account moves from Meta to Zernio in place.
 *
 * Campaigns, sent-message logs and returning people are all keyed by Instagram
 * ids that Meta gave us. If Zernio reported different ones, campaigns would stop
 * matching and the comment sweep would message a week of commenters again. So
 * the ids are compared on real posts and comments, and nothing to compare
 * counts as a problem too.
 */
export async function checkSwitch({ instagramAccountId, zernio }: {
  instagramAccountId: string; zernio: InstagramContext;
}) {
  const problems: string[] = [];
  const campaigns = await prisma.automation.findMany({
    where: { instagramAccountId, isActive: true, postId: { not: null } },
    select: { name: true, postId: true },
  });
  const posts = new Set((await getUserMedia({ context: zernio, limit: 100 })).map(p => p.id));
  const missing = campaigns.filter(c => !posts.has(c.postId!));
  if (missing.length) problems.push(`Zernio does not list the post of: ${missing.map(c => c.name).join(', ')}.`);

  const since = Date.now() - WEEK_MS;
  const logs = await prisma.dmLog.findMany({
    where: {
      instagramAccountId, status: 'SENT', createdAt: { gt: new Date(since) },
      NOT: [{ commentId: { startsWith: 'reveal:' } }, { commentId: { startsWith: 'dm:' } }],
      automation: { isActive: true, postId: { not: null } },
    },
    select: { commentId: true, commenterId: true, automation: { select: { postId: true } } },
    orderBy: { createdAt: 'desc' },
  });
  const comparedPosts = [...new Set(logs.map(l => l.automation.postId!))].slice(0, COMPARE_POSTS);
  const authors = new Map<string, string | undefined>();
  for (const mediaId of comparedPosts) {
    for (const c of await getRecentMediaComments({ context: zernio, mediaId, sinceMs: since })) authors.set(c.id, c.from?.id);
  }
  const compared = logs.filter(l => comparedPosts.includes(l.automation.postId!));
  const found = compared.filter(l => authors.has(l.commentId));
  // A few comments may have been deleted since; most must still be there.
  if (found.length * 2 <= compared.length) {
    problems.push(`Zernio recognises only ${found.length} of ${compared.length} recently answered comments.`);
  }
  const otherPerson = found.filter(l => authors.get(l.commentId) !== l.commenterId).length;
  if (otherPerson) problems.push(`Zernio gives ${otherPerson} of ${found.length} commenters a different id.`);

  return { problems, campaigns: campaigns.length, comparedComments: compared.length, matchedComments: found.length - otherPerson };
}
