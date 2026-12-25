import type { List, ManagerAdapter } from '../contract/v1.ts';

const lists = {
  actions: { domain: 'actions', entries: [
    {
      id: 'welcome-viewer', title: 'Welcome a viewer', summary: 'Send a welcome message when someone joins the live.',
      templateVersion: 1, actionTypes: ['fixture.chat.send'], trigger: 'live.join',
    },
    {
      id: 'thank-gifter', title: 'Thank a gifter', summary: 'Send a thank-you message when a viewer gives a gift.',
      templateVersion: 1, actionTypes: ['fixture.chat.send'], trigger: 'live.gift',
    },
  ] },
  conditions: { domain: 'conditions', entries: [
    {
      id: 'chatCommand', title: 'Chat command', summary: 'Match the beginning of a chat message.',
      triggers: ['tiktok.chat', 'live.chat'],
    },
  ] },
  profiles: { domain: 'profiles', entries: [
    {
      id: 'fixture-live-starter', title: 'Live starter', summary: 'Group welcome and thank-you templates for a live.',
      profileVersion: 1, templateCount: 2,
    },
  ] },
  plugins: { domain: 'plugins', entries: [
    {
      id: 'example/stream-clock@1.2.0', title: 'Stream clock', summary: 'Show elapsed time during a stream.',
      publisher: 'example', version: '1.2.0', source: 'reviewed',
    },
  ] },
} satisfies Record<string, List>;

export const fixtureAdapter: ManagerAdapter = {
  async capabilities() {
    return { actions: true, conditions: true, profiles: true, plugins: true };
  },
  async list(domain) {
    return lists[domain];
  },
};
