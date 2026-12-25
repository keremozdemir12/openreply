import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ campaigns: vi.fn(), createEvent: vi.fn(), add: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: {
  instagramAccount: { findMany: async () => [{ id: 'row', instagramId: 'ig', workspaceId: 'ours' }] },
  automation: { findMany: m.campaigns },
  webhookEvent: { create: m.createEvent, update: async () => ({}) },
  dmLog: { findMany: async () => [] },
} }));
vi.mock('@/lib/queue/client', () => ({
  getDMQueue: () => ({ add: m.add }), MESSAGE_JOB_NAME: 'process-message', POSTBACK_JOB_NAME: 'process-postback',
}));
import { processInstagramWebhook } from '@/lib/queue/process-webhook';

const receive = (messaging: object) => processInstagramWebhook({
  provider: 'ZERNIO', workspaceId: 'ours',
  payload: { object: 'instagram', entry: [{ id: 'ig', time: 1, messaging: [{ sender: { id: 'friend' }, ...messaging }] }] } as never,
});

beforeEach(() => {
  m.campaigns.mockReset().mockResolvedValue([]);
  m.createEvent.mockReset().mockResolvedValue({ id: 'event' });
  m.add.mockReset();
});

it('neither stores nor queues a private message when no campaign answers DMs', async () => {
  await receive({ message: { mid: 'mid', text: 'private words' } });
  expect(m.createEvent).toHaveBeenCalledOnce();
  expect(JSON.stringify(m.createEvent.mock.calls)).not.toContain('private words');
  expect(JSON.stringify(m.createEvent.mock.calls)).toContain('mid');
  expect(m.add).not.toHaveBeenCalled();
});

it('still hands the text to a campaign that answers DMs', async () => {
  m.campaigns.mockResolvedValue([{ instagramAccountId: 'row' }]);
  await receive({ message: { mid: 'mid', text: 'plan' } });
  expect(m.add).toHaveBeenCalledWith('process-message', expect.objectContaining({ messageText: 'plan' }), expect.anything());
  expect(JSON.stringify(m.createEvent.mock.calls)).not.toContain('plan');
});

it('still queues button taps', async () => {
  await receive({ postback: { mid: 'tap', payload: 'followcheck:auto' } });
  expect(m.add).toHaveBeenCalledWith('process-postback', expect.objectContaining({ payload: 'followcheck:auto', userId: 'friend' }), expect.anything());
});
