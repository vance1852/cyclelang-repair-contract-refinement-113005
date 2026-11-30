import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("两段长度相加正确，却引用不同实例。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(records.events[2].span[1],records.requests[0].n);
  assert.notEqual(records.events[1].part,records.events[2].part);
});
