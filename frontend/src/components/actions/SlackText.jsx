import React from 'react';
import { ExternalLink } from '../TodayPage.jsx';

const MARKUP = /<([^|>]+)\|([^>]*)>|\*([^*\n]+)\*/g;
const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** A Slack message as the channel will show it: links and bold text instead of their markup. */
export default function SlackText({ text }) {
  const parts = [];
  let end = 0;
  for (const match of text.matchAll(MARKUP)) {
    const [all, url, label, bold] = match;
    parts.push(unescape(text.slice(end, match.index)));
    parts.push(url
      ? <ExternalLink key={match.index} url={url}>{unescape(label)}</ExternalLink>
      : <strong key={match.index}>{unescape(bold)}</strong>);
    end = match.index + all.length;
  }
  return <p className="inbox-message-text">{parts}{unescape(text.slice(end))}</p>;
}
