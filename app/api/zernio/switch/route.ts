import { NextResponse } from 'next/server';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { createInstagramContext, getUserInfo } from '@/lib/instagram/provider';
import { decryptToken } from '@/lib/meta/oauth';
import { seedTapProbes } from '@/lib/queue/dm-worker';
import { checkSwitch } from '@/lib/zernio/check-switch';
import { loadConnection } from '@/lib/zernio/load-connection';
import { withConnectionLock } from '@/lib/zernio/lock-connection';
import { listInstagramAccounts } from '@/lib/zernio/manage-remote';
import { ConnectionError, readBody, withZernioManagement } from '@/lib/zernio/route-handler';

export const maxDuration = 60;

const bodySchema = z.object({ accountId: z.string().min(1), provider: z.enum(['META', 'ZERNIO']) });

async function findAccount({ workspaceId, accountId }: { workspaceId: string; accountId: string }) {
  const account = await prisma.instagramAccount.findFirst({ where: { id: accountId, workspaceId } });
  // An account first connected through Zernio has no Meta token to run on.
  if (!account?.accessToken) throw new ConnectionError('This account cannot switch provider.', 404);
  return account;
}

async function check({ workspaceId, accountId }: { workspaceId: string; accountId: string }) {
  const account = await findAccount({ workspaceId, accountId });
  if (account.provider !== 'META') throw new ConnectionError('This account already runs on Zernio.', 409);
  const connection = await loadConnection(workspaceId);
  if (!connection.profileId || !connection.webhookId) throw new ConnectionError('Select a profile and finish webhook setup first.');
  const remote = (await listInstagramAccounts({ apiKey: connection.apiKey, profileId: connection.profileId })).find(a => a.instagramId === account.instagramId);
  if (!remote) throw new ConnectionError(`Connect @${account.username} in Zernio first.`, 409);
  const report = await checkSwitch({
    instagramAccountId: account.id,
    zernio: { provider: 'ZERNIO', apiKey: connection.apiKey, accountId: remote.id, instagramId: account.instagramId },
  });
  return { account, connection, remote, report };
}

/** Without `accountId`: the accounts that can switch, from the database alone, so moving back works while Zernio is down. */
export const GET = withZernioManagement(async ({ workspaceId }, request) => {
  const accountId = new URL(request.url).searchParams.get('accountId');
  if (accountId) return NextResponse.json({ success: true, data: (await check({ workspaceId, accountId })).report });
  const accounts = await prisma.instagramAccount.findMany({
    where: { workspaceId, accessToken: { not: '' } }, select: { id: true, username: true, provider: true },
  });
  return NextResponse.json({ success: true, data: { accounts } });
});

/**
 * Moves an account between providers in place: the row, its campaigns, links and
 * logs stay, and so does the Meta token, which is what makes moving back possible.
 */
export const POST = withZernioManagement(async ({ workspaceId }, request) => {
  const { accountId, provider } = await readBody(request, bodySchema);

  if (provider === 'ZERNIO') {
    const { account, connection, remote, report } = await check({ workspaceId, accountId });
    if (report.problems.length) throw new ConnectionError(report.problems.join(' '), 409);
    await withConnectionLock(workspaceId, async tx => {
      const current = await tx.zernioConnection.findUnique({ where: { workspaceId } });
      if (!current || current.profileId !== connection.profileId || current.webhookId !== connection.webhookId || decryptToken(current.apiKey) !== connection.apiKey) throw new ConnectionError('Connection settings changed. Refresh and try again.');
      const moved = await tx.instagramAccount.updateMany({
        where: { id: account.id, workspaceId, provider: 'META' },
        // connectedAt marks the move: prompts sent before it finish on Meta.
        data: { provider: 'ZERNIO', zernioAccountId: remote.id, webhookSubscribed: true, connectedAt: new Date() },
      });
      if (!moved.count) throw new ConnectionError('This account connection changed. Refresh and try again.', 409);
    });
  } else {
    const account = await findAccount({ workspaceId, accountId });
    if (account.provider !== 'ZERNIO') throw new ConnectionError('This account already runs on Meta.', 409);
    await getUserInfo({ context: await createInstagramContext({ ...account, provider: 'META' }) }).catch(() => {
      throw new ConnectionError('Meta no longer accepts the saved login. Reconnect the account through Meta instead.', 409);
    });
    const moved = await prisma.instagramAccount.updateMany({
      where: { id: account.id, workspaceId, provider: 'ZERNIO' }, data: { provider: 'META', zernioAccountId: null },
    });
    if (!moved.count) throw new ConnectionError('This account connection changed. Refresh and try again.', 409);
    // People prompted while on Zernio have no probe yet, and Meta will not
    // report their taps. The worker seeds them on its next start if this fails.
    await seedTapProbes().catch(() => {});
  }

  await prisma.operationalEvent.create({
    data: { workspaceId, source: 'SYSTEM', level: 'INFO', message: `Instagram account moved to ${provider}`, payload: { accountId } },
  }).catch(() => {});
  return NextResponse.json({ success: true });
});
