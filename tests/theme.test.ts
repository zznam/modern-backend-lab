import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const files = readdirSync('public', { recursive: true }).map(String);
const read = (file: string) => readFileSync(`public/${file}`, 'utf8');
const theme = read('theme.css');

describe('theme', () => {
  it('is loaded before anything is drawn, on every page', () => {
    const pages = files.filter(file => file.endsWith('.html'));
    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) {
      const head = read(page).split('</head>')[0];
      // `defer`, `async` or a later place would show the wrong theme first.
      expect(head, page).toMatch(/<title>[^<]*<\/title>\s*<script src="\/theme\.js"><\/script>\s*<link rel="stylesheet" href="\/theme\.css">/);
      expect(read(page).includes('class="theme-choice"') || page === 'studio.html', `${page} has no theme menu`).toBe(true);
    }
  });

  it('holds every color: other files name one, and each name exists', () => {
    const defined = new Set([...files.filter(file => file.endsWith('.css')).map(read).join('\n').matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]));
    for (const file of files.filter(name => /\.(?:css|js)$/.test(name))) {
      const source = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [, name] of source.matchAll(/var\((--[\w-]+)/g)) expect(defined, `${file} uses ${name}`).toContain(name);
      if (file === 'theme.css' || !file.endsWith('.css')) continue;
      const values = [...source.matchAll(/:([^;{}]+)[;}]/g)].map(match => match[1]);
      expect(values.filter(value => /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|white|black)\b/i.test(value)), file).toEqual([]);
    }
  });

  it('gives every text and surface color a light and a dark value', () => {
    const tokens = [...theme.split('@media print')[0].matchAll(/(--[\w-]+): ([^;]+);/g)];
    const single = tokens.filter(([, , value]) => !value.startsWith('light-dark(')).map(([, name]) => name);
    expect(single.filter(name => !/^--(?:wash|strong|brand|on-strong|backdrop)/.test(name))).toEqual([]);
  });
});
