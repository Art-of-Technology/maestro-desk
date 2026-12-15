import { expect, mock, test } from 'bun:test';

const webhookCalls: string[] = [], slackCalls: string[] = [];
mock.module('./lib/outgoing-webhooks.js', () => ({
  dispatchTicketEvent: async ({ ticketId }: { ticketId: string }) => {
    webhookCalls.push(ticketId);
    if (ticketId === 'first') throw Error('Synthetic webhook enqueue failure');
  },
}));
mock.module('./lib/slack-notify.js', () => ({
  notifySlack: async ({ ticketId }: { ticketId: string }) => {
    slackCalls.push(ticketId);
    if (ticketId === 'first') throw Error('Synthetic Slack failure');
  },
}));
const { announceTicketCreated } = await import('./lib/ticket-events.js');

test('announcement failures are contained and cannot interrupt later tickets in an import', async () => {
  for (const slack of ['await', 'background'] as const) {
    webhookCalls.length = 0; slackCalls.length = 0;
    const assigned: string[] = [];
    for (const ticketId of ['first', 'second']) {
      assigned.push(ticketId);
      await announceTicketCreated('workspace', ticketId, { slack });
    }
    expect(assigned).toEqual(['first', 'second']);
    expect(webhookCalls).toEqual(['first', 'second']);
    expect(slackCalls).toEqual(['first', 'second']);
  }
});
