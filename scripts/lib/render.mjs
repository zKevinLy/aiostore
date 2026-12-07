// The README table, derived from sources.json. Pure functions, so `validate` can check the files are up to date.

import { sourceUrl } from './manifest.mjs';

export const TABLE_START = '<!-- sources:start -->';
export const TABLE_END = '<!-- sources:end -->';

export const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

const HOSTS = { github: 'https://github.com', gitlab: 'https://gitlab.com' };

const homepageOf = (source) =>
  source.homepage ?? (HOSTS[source.type] ? `${HOSTS[source.type]}/${source.repo}` : undefined);

const cell = (text) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

/** The markdown table that goes between the README's markers. */
export function renderTable(manifest) {
  const rows = manifest.sources.map((source) => {
    const homepage = homepageOf(source);
    const name = homepage ? `[${cell(source.name)}](${homepage})` : cell(source.name);
    const kind = source.type === 'external' ? 'External' : 'Generated';
    return `| ${name} | ${cell(source.description)} | ${kind} | \`${sourceUrl(manifest, source)}\` |`;
  });

  return [
    '| Source | About | Kind | Source URL |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

/** Replaces what's between the markers; throws if the README lost them. */
export function applyTable(readme, table) {
  const start = readme.indexOf(TABLE_START);
  const end = readme.indexOf(TABLE_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`README.md needs ${TABLE_START} and ${TABLE_END} markers around the table`);
  }
  return `${readme.slice(0, start + TABLE_START.length)}\n${table}\n${readme.slice(end)}`;
}
