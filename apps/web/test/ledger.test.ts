import assert from 'node:assert/strict';
import test from 'node:test';
import { money, parseMoney } from '../src/client';

test('parse euro amounts into exact integer cents', () => {
  assert.equal(parseMoney('12'), 1_200);
  assert.equal(parseMoney('12.3'), 1_230);
  assert.equal(parseMoney('12.34'), 1_234);
  assert.equal(parseMoney('1,234.56'), 123_456);
  assert.equal(parseMoney('  -0.50 '), -50);
  assert.equal(parseMoney('0'), 0);
  assert.equal(parseMoney('0.00'), 0);
  assert.equal(parseMoney('1.234'), null);
  assert.equal(parseMoney('12.'), null);
  assert.equal(parseMoney('.50'), null);
  assert.equal(parseMoney('abc'), null);
  assert.equal(parseMoney(''), null);
});

test('format cent balances without floating point drift', () => {
  assert.equal(money(0, 'EUR'), '€0.00');
  assert.equal(money(123_456, 'EUR'), '€1,234.56');
  assert.equal(money(-123_456, 'EUR'), '-€1,234.56');
  assert.equal(money(1, 'EUR'), '€0.01');
  assert.equal(money(999_999_999, 'EUR'), '€9,999,999.99');
});
