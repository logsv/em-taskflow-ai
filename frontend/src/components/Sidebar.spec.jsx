import { describe, it, expect } from 'vitest';
import { plainText, deriveShortHeader } from './Sidebar';

describe('sidebar thread text', () => {
  it('shows a markdown answer as plain words', () => {
    const md = '## **Sprint risk**\n\n| Ticket | Status |\n|---|---|\n| [ENG-12](https://x/ENG-12) | `Blocked` |\n\n- one\n> quote';
    const text = plainText(md);
    expect(text).not.toMatch(/[#*|`>[\]]|---|https?:/);
    expect(text).toContain('Sprint risk');
    expect(text).toContain('ENG-12');
    expect(text).toContain('Blocked');
  });

  it('titles a thread from its first real line, shortened', () => {
    expect(deriveShortHeader('\n\n### Why is the release late and who is blocked on review?')).toBe('Why is the release late and who is…');
    expect(deriveShortHeader('```js\nx\n```')).toBe('New chat');
    expect(deriveShortHeader(null)).toBe('New chat');
  });
});
