import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemsToBlocks } from '../src/ingest/layout.ts';
import { chunkPages } from '../src/ingest/chunk.ts';
import type { Item } from '../src/ingest/types.ts';

const it = (str: string, x: number, y: number): Item => ({ str, x, y, w: str.length * 5, h: 10 });

test('prose becomes paragraphs, table becomes markdown with aligned columns', () => {
  const items: Item[] = [
    it('The fee schedule is below.', 50, 700),
    it('Plan', 50, 660), it('Monthly fee', 200, 660), it('Notice period', 350, 660),
    it('Basic', 50, 645), it('$10', 200, 645), it('30 days', 350, 645),
    it('Pro', 50, 630), it('$25', 200, 630), it('60 days', 350, 630),
    it('Trailing paragraph text here.', 50, 580),
  ];
  const blocks = itemsToBlocks(items);
  assert.equal(blocks.map((b) => b.kind).join(), 'text,table,text');
  const t = blocks[1].text.split('\n');
  assert.equal(t[0], '| Plan | Monthly fee | Notice period |');
  assert.equal(t[2], '| Basic | $10 | 30 days |');
  assert.equal(t[3], '| Pro | $25 | 60 days |');
});

test('empty cell keeps column alignment', () => {
  const items: Item[] = [
    it('Item', 50, 700), it('Qty', 200, 700), it('Price', 350, 700),
    it('Widget', 50, 685), it('$5', 350, 685),
    it('Gadget', 50, 670), it('3', 200, 670), it('$9', 350, 670),
  ];
  const t = itemsToBlocks(items)[0].text.split('\n');
  assert.equal(t[2], '| Widget |  | $5 |');
});

test('long text is split with bounded size; table header repeats', () => {
  const longText = Array(60).fill('Sentence about payment terms and penalties.').join(' ');
  const rows = Array.from({ length: 120 }, (_, i) => `| row${i} | value ${i} | something |`);
  const table = ['| A | B | C |', '| --- | --- | --- |', ...rows].join('\n');
  const chunks = chunkPages([{ page: 1, blocks: [{ kind: 'text', text: longText }, { kind: 'table', text: table }] }]);
  assert.ok(chunks.filter((c) => c.kind === 'text').every((c) => c.text.length <= 1400));
  const tabs = chunks.filter((c) => c.kind === 'table');
  assert.ok(tabs.length > 1);
  assert.ok(tabs.every((c) => c.text.startsWith('| A | B | C |')));
  assert.equal(tabs.flatMap((c) => c.text.split('\n').slice(2)).length, 120);
});

test('wrapped cell stays in table row and right-aligned numbers keep column alignment', () => {
  const items: Item[] = [
    it('Item', 50, 700), it('Amount', 200, 700), it('Notes', 320, 700),
    it('Alpha', 50, 685), it('$10', 250, 685), it('First line', 320, 685),
    it('continues', 320, 673),
    it('Beta', 50, 658), it('$200', 245, 658),
  ];
  const blocks = itemsToBlocks(items);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'table');
  const rows = blocks[0].text.split('\n');
  assert.equal(rows[2], '| Alpha | $10 | First line continues |');
  assert.equal(rows[3], '| Beta | $200 |  |');
});

test('chunkPages starts a new chunk when heading changes', () => {
  const chunks = chunkPages([{ page: 1, blocks: [
    { kind: 'text', heading: 'One', text: 'First section text.' },
    { kind: 'text', heading: 'Two', text: 'Second section text.' },
  ] }]);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].heading, 'One');
  assert.equal(chunks[1].heading, 'Two');
});
