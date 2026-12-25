import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), txUpdateMany: vi.fn(), connection: vi.fn(),
  campaigns: vi.fn(), logs: vi.fn(), event: vi.fn(),
  posts: vi.fn(), comments: vi.fn(), userInfo: vi.fn(), remote: vi.fn(), load: vi.fn(), seed: vi.fn(),
}));
vi.mock('@/lib/db/client', () => ({ prisma: {
  instagramAccount: { findFirst: m.findFirst, findMany: m.findMany, updateMany: m.updateMany },
  automation: { findMany: m.campaigns }, dmLog: { findMany: m.logs }, operationalEvent: { create: m.event },
} }));
vi.mock('@/lib/zernio/route-handler', () => ({
  ConnectionError: class extends Error {},
  readBody: (request: Request) => request.json(),
  withZernioManagement: (handler: (context: { workspaceId: string }, request: Request) => Promise<Response>) => (request: Request) => handler({ workspaceId: 'ours' }, request),
}));
vi.mock('@/lib/zernio/load-connection', () => ({ loadConnection: m.load }));
vi.mock('@/lib/meta/oauth', () => ({ decryptToken: (token: string) => token }));
vi.mock('@/lib/zernio/manage-remote', () => ({ listInstagramAccounts: m.remote }));
vi.mock('@/lib/zernio/lock-connection', () => ({
  withConnectionLock: async (_id: string, action: (tx: unknown) => Promise<void>) => action({
    zernioConnection: { findUnique: m.connection }, instagramAccount: { updateMany: m.txUpdateMany },
  }),
}));
vi.mock('@/lib/instagram/provider', () => ({
  createInstagramContext: async (a: { provider: string }) => ({ provider: a.provider }),
  getUserInfo: m.userInfo, getUserMedia: m.posts, getRecentMediaComments: m.comments,
}));
vi.mock('@/lib/queue/dm-worker', () => ({ seedTapProbes: m.seed }));

import { GET, POST } from '@/app/api/zernio/switch/route';

const url = 'https://open.example/api/zernio/switch';
const move = (provider: string) => POST(new Request(url, { method: 'POST', body: JSON.stringify({ accountId: 'row', provider }) }));
const row = { id: 'row', workspaceId: 'ours', instagramId: 'ig', username: 'main', provider: 'META', accessToken: 'saved' };
const saved = { apiKey: 'key', profileId: 'profile', webhookId: 'hook' };

beforeEach(() => {
  vi.resetAllMocks();
  m.findFirst.mockResolvedValue(row);
  m.load.mockResolvedValue(saved);
  m.connection.mockResolvedValue(saved);
  m.remote.mockResolvedValue([{ id: 'remote', instagramId: 'ig', username: 'main', name: null }]);
  m.campaigns.mockResolvedValue([{ name: 'PLAN', postId: 'post' }]);
  m.posts.mockResolvedValue([{ id: 'post' }]);
  m.logs.mockResolvedValue([{ commentId: 'c1', commenterId: 'p1', automation: { postId: 'post' } }]);
  m.comments.mockResolvedValue([{ id: 'c1', from: { id: 'p1' } }]);
  m.txUpdateMany.mockResolvedValue({ count: 1 });
  m.updateMany.mockResolvedValue({ count: 1 });
  m.event.mockResolvedValue({});
  m.seed.mockResolvedValue(0);
  m.userInfo.mockResolvedValue({ id: 'ig' });
});

describe('moving to Zernio', () => {
  it('changes only the connection of the existing row and keeps the Meta token', async () => {
    await move('ZERNIO');
    expect(m.txUpdateMany).toHaveBeenCalledWith({
      where: { id: 'row', workspaceId: 'ours', provider: 'META' },
      data: { provider: 'ZERNIO', zernioAccountId: 'remote', webhookSubscribed: true, connectedAt: expect.any(Date) },
    });
  });

  it.each([
    ['a campaign post Zernio does not list', () => m.posts.mockResolvedValue([{ id: 'other' }]), 'PLAN'],
    ['comment ids that differ', () => m.comments.mockResolvedValue([{ id: 'x1', from: { id: 'p1' } }]), '0 of 1'],
    ['commenter ids that differ', () => m.comments.mockResolvedValue([{ id: 'c1', from: { id: 'zz' } }]), 'different id'],
    ['nothing to compare', () => m.logs.mockResolvedValue([]), '0 of 0'],
    ['an account not connected in Zernio', () => m.remote.mockResolvedValue([]), 'Connect @main in Zernio first'],
    ['settings that changed meanwhile', () => m.connection.mockResolvedValue({ ...saved, webhookId: 'new' }), 'settings changed'],
  ])('refuses on %s', async (_name, arrange, message) => {
    arrange();
    await expect(move('ZERNIO')).rejects.toThrow(message);
    expect(m.txUpdateMany).not.toHaveBeenCalled();
  });

  it('checks without changing anything', async () => {
    const body = await (await GET(new Request(`${url}?accountId=row`))).json();
    expect(body.data).toEqual({ problems: [], campaigns: 1, comparedComments: 1, matchedComments: 1 });
    expect(m.txUpdateMany).not.toHaveBeenCalled();
    expect(m.updateMany).not.toHaveBeenCalled();
  });
});

describe('moving back to Meta', () => {
  beforeEach(() => m.findFirst.mockResolvedValue({ ...row, provider: 'ZERNIO' }));

  it('works while Zernio is down and picks up people waiting on a prompt', async () => {
    m.load.mockRejectedValue(new Error('down'));
    m.remote.mockRejectedValue(new Error('down'));
    m.findMany.mockResolvedValue([{ id: 'row', username: 'main', provider: 'ZERNIO' }]);
    expect((await (await GET(new Request(url))).json()).data.accounts).toHaveLength(1);
    await move('META');
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { id: 'row', workspaceId: 'ours', provider: 'ZERNIO' }, data: { provider: 'META', zernioAccountId: null },
    });
    expect(m.seed).toHaveBeenCalled();
  });

  it('stays on Zernio when Meta rejects the saved login', async () => {
    m.userInfo.mockRejectedValue(new Error('expired'));
    await expect(move('META')).rejects.toThrow('no longer accepts');
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it('refuses an account that never had a Meta login', async () => {
    m.findFirst.mockResolvedValue({ ...row, provider: 'ZERNIO', accessToken: '' });
    await expect(move('META')).rejects.toThrow('cannot switch');
  });
});
