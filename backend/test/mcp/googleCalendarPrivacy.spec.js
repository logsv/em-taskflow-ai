import googleCalendarClient from '../../src/integrations/clients/GoogleCalendarClient.js';
import { createNativeGoogleCalendarTools, withoutJoinDetails } from '../../src/mcp/google.js';

const EVENT = {
  id: 'e1', summary: 'Planning', status: 'confirmed', htmlLink: 'https://calendar.google.com/event?eid=1',
  description: 'Agenda: review the roadmap<br>Join: <a href="https://teams.microsoft.com/l/meetup-join/abc">Click here</a><br>https://us02web.zoom.us/j/123?pwd=zzTop\nMeeting ID: 111 222 333 444\nPasscode: aB3xYz9\n+14155550100,,123456#',
  location: 'https://meet.google.com/abc-defg-hij',
  start: { dateTime: '2026-12-23T10:00:00Z' }, end: { dateTime: '2026-12-23T10:30:00Z' },
  hangoutLink: 'https://meet.google.com/abc-defg-hij',
  conferenceData: { entryPoints: [{ passcode: 'aB3xYz9' }] },
  organizer: { email: 'lee@corp.io' },
  attendees: [
    { email: 'me@corp.io', self: true, responseStatus: 'needsAction' },
    { email: 'lee@corp.io', responseStatus: 'accepted' },
    { email: 'kim@corp.io', responseStatus: 'declined' },
  ],
};
const SECRET = /aB3xYz9|zzTop|111 222|123456|teams\.microsoft|zoom\.us|meet\.google/;
const tool = (name) => createNativeGoogleCalendarTools().find((t) => t.name === name);

describe('Calendar tools keep join details private', () => {
  it('lists events without links, ids or passcodes, and keeps the agenda', async () => {
    spyOn(googleCalendarClient, 'getEvents').and.resolveTo([EVENT]);
    const out = await tool('get_calendar_events').invoke({});
    expect(out).not.toMatch(SECRET);
    const [event] = JSON.parse(out);
    expect(event.description).toContain('Agenda: review the roadmap');
    expect(event.attendees).toEqual(['me@corp.io', 'lee@corp.io', 'kim@corp.io']);
    expect(event.my_response).toBe('no reply');
    expect(event.responses).toEqual({ 'me@corp.io': 'no reply', 'lee@corp.io': 'accepted', 'kim@corp.io': 'declined' });
  });

  it('applies the same rule to one event and to a created event', async () => {
    spyOn(googleCalendarClient, 'getEventDetails').and.resolveTo(EVENT);
    spyOn(googleCalendarClient, 'createEvent').and.resolveTo(EVENT);
    const details = await tool('get_event_details').invoke({ eventId: 'e1' });
    expect(details).not.toMatch(SECRET);
    expect(JSON.parse(details).organizer).toBe('lee@corp.io');
    const created = await tool('create_calendar_event').invoke({ summary: 'Planning', start_time: 'a', end_time: 'b' });
    expect(created).not.toMatch(SECRET);
    expect(JSON.parse(created).success).toBe(true);
  });

  it('leaves ordinary text, links and rooms alone', () => {
    const text = 'Discuss password reset flow, see https://corp.io/doc. Room 4B';
    expect(withoutJoinDetails(text)).toBe(text);
    expect(withoutJoinDetails(null)).toBe('');
  });
});
