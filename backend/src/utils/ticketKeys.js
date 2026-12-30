const TICKET_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;

/** The Jira ticket keys written in these texts, each once. */
export const ticketKeys = (...texts) => [...new Set(texts.join(' ').match(TICKET_KEY) || [])];
