import { NotionClient } from '../../src/integrations/clients/NotionClient.js';
import { remoteMcpClient } from '../../src/integrations/clients/RemoteMcpClient.js';

const ID = (n) => String(n).padStart(32, '0');
const url = (n) => `https://app.notion.com/p/${ID(n)}`;

describe('Reading a Notion section', () => {
  let client;
  let pages;
  let databases;
  const page = (n, title, content = '', editedAt = '2026-12-01T00:00:00Z') => ({ title, url: url(n), page_last_edited_at: editedAt, text: `<page url="${url(n)}">\n<properties>{}</properties>\n<content>\n${content}\n</content>\n</page>` });
  const child = (n, title) => `<page url="${url(n)}">\n${title}\n</page>`;
  const database = (n, title) => `<database url="${url(n)}" inline="true">${title}</database>`;

  beforeEach(() => {
    client = new NotionClient();
    pages = {};
    databases = {};
    spyOn(client, 'resolveCredentials').and.resolveTo({ authHeader: '' });
    spyOn(remoteMcpClient, 'isConnected').and.resolveTo(true);
    spyOn(remoteMcpClient, 'callTool').and.callFake(async (_name, _tool, { id }) => {
      if (!pages[id]) throw new Error(`no access to ${id}`);
      return pages[id];
    });
    spyOn(remoteMcpClient, 'notionDatabaseRows').and.callFake(async (id) => databases[id]);
  });

  it('walks through subpages and databases once each, and does not follow links', async () => {
    pages[ID(1)] = page(1, 'Team', `${child(2, 'Guides')}\n<mention-page url="${url(9)}">Elsewhere</mention-page>\n${database(5, 'Tasks')}`);
    pages[ID(2)] = page(2, 'Guides', child(1, 'Team'), '2026-01-01T00:00:00Z');
    databases[ID(5)] = {
      title: 'Tasks', more: false, properties: { Name: 'title', Status: 'status', Due: 'date', Owner: 'person' },
      rows: [
        { Name: 'Renew', Status: 'To do', 'date:Due:start': '2026-12-20', Owner: '[]', url: 'u1' },
        { Name: 'Hire', Status: 'Doing', Owner: '["user://11111111-1111-1111-1111-111111111111"]', url: 'u2' },
        { Name: 'Old', Status: 'Done', Owner: '', url: 'u3' },
      ],
    };
    const section = await client.readSection(ID(1));
    expect(section.pages.map((p) => [p.title, p.editedAt])).toEqual([['Team', '2026-12-01T00:00:00Z'], ['Guides', '2026-01-01T00:00:00Z']]);
    // An owner whose name is not known is still an owner.
    expect(section.tasks.map((t) => [t.title, t.due, t.hasOwner])).toEqual([['Renew', '2026-12-20', false], ['Hire', null, true]]);
    expect([section.title, section.firstViewOnly, section.unread]).toEqual(['Team', true, []]);
  });

  it('names what could not be read, and databases that hold no tasks', async () => {
    pages[ID(1)] = page(1, 'Team', `${child(2, 'Private')}\n${database(5, 'Books')}\n${database(6, 'Backlog')}`);
    databases[ID(5)] = { title: 'Books', more: false, properties: { Name: 'title' }, rows: [{ Name: 'x', url: 'u' }] };
    databases[ID(6)] = { title: 'Backlog', more: true, properties: { Name: 'title', Status: 'status' }, rows: [{ Name: 'x', Status: 'New', url: 'u' }] };
    const section = await client.readSection(ID(1));
    expect(section).toEqual(jasmine.objectContaining({ unread: ['Private'], otherDatabases: ['Books'], partialDatabases: ['Backlog'] }));
    expect([section.tasks[0].due, section.tasks[0].hasOwner]).toEqual([undefined, undefined]);
  });

  it('stops at its limit and says how much is left', async () => {
    pages[ID(1)] = page(1, 'Big', Array.from({ length: 50 }, (_, i) => child(i + 100, `P${i}`)).join('\n'));
    for (let i = 0; i < 50; i += 1) pages[ID(i + 100)] = page(i + 100, `P${i}`);
    const section = await client.readSection(ID(1));
    expect([section.pages.length, section.notReached]).toEqual([40, 11]);
  });

  it('fails when the page itself cannot be read', async () => {
    await expectAsync(client.readSection(ID(1))).toBeRejectedWithError(/no access/);
  });

  it('reads the same from the REST API', async () => {
    client.resolveCredentials.and.resolveTo({ authHeader: 'Bearer x' });
    spyOn(client, 'getPageContent').and.callFake(async (id) => ({
      url: `https://n/${id}`, title: id, last_edited_time: '2026-01-01T00:00:00Z',
      blocks: id === 'root' ? [{ type: 'child_page', id: 'sub', child_page: { title: 'Sub' } }, { type: 'toggle', has_children: true }] : [],
    }));
    const section = await client.readSection('root');
    expect(section.pages.map((p) => p.title)).toEqual(['root', 'sub']);
    expect([section.nested, section.firstViewOnly]).toEqual([true, false]);
  });
});
