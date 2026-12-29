import test from 'node:test'
import assert from 'node:assert/strict'
import { pickBestByDomain, matchAssignedDomain } from '../src/strategy-manager.mjs'

test('pickBestByDomain выбирает стратегию с максимальным successPercentage', () => {
  const result = {
    results: [
      {
        strategy: { name: 'strategy-a', args: ['--oob', '1'] },
        byDomain: {
          'example.com': { success: 10, total: 10, successPercentage: 100, medianTlsMs: 250 },
        },
      },
      {
        strategy: { name: 'strategy-b', args: ['--oob', '3+s'] },
        byDomain: {
          'example.com': { success: 8, total: 10, successPercentage: 80, medianTlsMs: 40 },
        },
      },
    ],
  }
  const picked = pickBestByDomain(result, ['example.com'], [
    { name: 'strategy-a' },
    { name: 'strategy-b' },
  ])
  assert.equal(picked['example.com'].strategy, 'strategy-a')
  assert.equal(picked['example.com'].successPercentage, 100)
  assert.deepEqual(picked['example.com'].args, ['--oob', '1'])
})

test('pickBestByDomain при равном успехе выбирает меньший medianTlsMs', () => {
  const result = {
    results: [
      {
        strategy: { name: 'slow', args: ['--oob', '1'] },
        byDomain: {
          'example.com': { success: 5, total: 5, successPercentage: 100, medianTlsMs: 300 },
        },
      },
      {
        strategy: { name: 'fast', args: ['--oob', '2'] },
        byDomain: {
          'example.com': { success: 5, total: 5, successPercentage: 100, medianTlsMs: 120 },
        },
      },
    ],
  }
  const picked = pickBestByDomain(result, ['example.com'], [
    { name: 'slow' },
    { name: 'fast' },
  ])
  assert.equal(picked['example.com'].strategy, 'fast')
})

test('pickBestByDomain при полном равенстве соблюдает порядок стратегий', () => {
  const result = {
    results: [
      {
        strategy: { name: 'second', args: ['--oob', '2'] },
        byDomain: {
          'example.com': { success: 3, total: 3, successPercentage: 100, medianTlsMs: 100 },
        },
      },
      {
        strategy: { name: 'first', args: ['--oob', '1'] },
        byDomain: {
          'example.com': { success: 3, total: 3, successPercentage: 100, medianTlsMs: 100 },
        },
      },
    ],
  }
  const picked = pickBestByDomain(result, ['example.com'], [
    { name: 'first' },
    { name: 'second' },
  ])
  assert.equal(picked['example.com'].strategy, 'first')
})

test('pickBestByDomain возвращает null для домена без успешных попыток', () => {
  const result = {
    results: [
      {
        strategy: { name: 'strategy-a', args: [] },
        byDomain: {
          'blocked.example': { success: 0, total: 3, successPercentage: 0, medianTlsMs: null },
          'partial.example': { success: 1, total: 4, successPercentage: 25, medianTlsMs: 500 },
        },
      },
    ],
  }
  const picked = pickBestByDomain(result, ['blocked.example', 'partial.example', 'missing.example'], [])
  assert.equal(picked['blocked.example'], null)
  assert.equal(picked['partial.example'].strategy, 'strategy-a')
  assert.equal(picked['partial.example'].successPercentage, 25)
  assert.equal(picked['missing.example'], null)
})

test('matchAssignedDomain находит точный домен и самый длинный суффикс', () => {
  const domains = {
    'example.com': {},
    'www.example.com': {},
    'other.org': {},
  }
  assert.equal(matchAssignedDomain('www.example.com', domains), 'www.example.com')
  assert.equal(matchAssignedDomain('api.www.example.com', domains), 'www.example.com')
  assert.equal(matchAssignedDomain('sub.example.com', domains), 'example.com')
  assert.equal(matchAssignedDomain('notexample.com', domains), null)
  assert.equal(matchAssignedDomain('unknown.net', domains), null)
})

test('matchAssignedDomain нормализует запрос и пустой список', () => {
  assert.equal(matchAssignedDomain('EXAMPLE.COM', { 'example.com': {} }), 'example.com')
  assert.equal(matchAssignedDomain('example.com', {}), null)
  assert.equal(matchAssignedDomain('', { 'example.com': {} }), null)
})
