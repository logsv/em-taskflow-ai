import React, { useState } from 'react';
import './GroupedActionList.css';

/** Items that share a cause, by the audit's id prefix, and how a group of them reads. */
const CAUSES = [
  { prefix: 'act_pr_', label: (n) => `${n} PRs waiting over 24h for review` },
  { prefix: 'act_jira_', label: (n) => `${n} blocked tickets` },
  { prefix: 'act_1on1_', label: (n) => `${n} overdue 1:1s` },
  { prefix: 'act_okr_', label: (n) => `${n} key results behind pace` },
];

const OPEN = ['PENDING', 'IN_PROGRESS'];

/**
 * Groups action items that share a cause and status into one row ("3 PRs waiting over 24h for
 * review"), so the same problem is not listed three times. A cause with one item, or an item with
 * no known cause, shows as its own card. Open items come first.
 */
export function groupActions(items = []) {
  const groups = [];
  const byKey = new Map();
  for (const item of items) {
    const cause = CAUSES.find((c) => String(item.id || '').startsWith(c.prefix));
    const key = cause ? `${cause.prefix}|${item.status}` : `item|${item.id}`;
    if (!byKey.has(key)) {
      const group = { key, cause, items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    byKey.get(key).items.push(item);
  }
  const rank = (g) => (OPEN.includes(g.items[0]?.status) ? 0 : 1);
  return groups
    .map((g, i) => ({ ...g, order: i }))
    .sort((a, b) => rank(a) - rank(b) || a.order - b.order)
    .map((g) => ({ key: g.key, items: g.items, label: g.cause && g.items.length > 1 ? g.cause.label(g.items.length) : null }));
}

export function GroupedActionList({ items, renderCard }) {
  const [expanded, setExpanded] = useState({});
  const groups = groupActions(items);
  return (
    <div className="grouped-action-list">
      {groups.map((group) => {
        if (!group.label) return <React.Fragment key={group.key}>{group.items.map(renderCard)}</React.Fragment>;
        const open = !!expanded[group.key];
        const worst = group.items.some((i) => i.severity === 'CRITICAL') ? 'critical' : 'warning';
        return (
          <div key={group.key} className={`action-group action-group-${worst}`}>
            <button
              type="button"
              className="action-group-head"
              aria-expanded={open}
              onClick={() => setExpanded((prev) => ({ ...prev, [group.key]: !open }))}
            >
              <span className="action-group-title">{group.label}</span>
              <span className="action-group-toggle">{open ? 'Hide' : `Show ${group.items.length}`}</span>
            </button>
            {open && <div className="action-group-items">{group.items.map(renderCard)}</div>}
          </div>
        );
      })}
    </div>
  );
}

export default GroupedActionList;
