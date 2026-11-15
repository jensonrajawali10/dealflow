import { describe, expect, it } from 'vitest';
import { namesMatch } from '../../src/congress/names';

describe('namesMatch', () => {
  it.each([
    ['Apple Inc. (AAPL)', 'Apple Inc.'],
    ['Microsoft Corporation (MSFT)', 'Microsoft Corp'],
    ['AT&T', 'AT&T Inc.'],
    ['Coca Cola', 'Coca-Cola Co'],
    ['JPMorgan', 'JP Morgan Chase'],
    ['Alphabet Inc. Class A (GOOGL)', 'Alphabet Inc. - Class A Common Stock'],
    ['Berkshire Hathaway Inc. Class B', 'Berkshire Hathaway Inc.'],
    ['SPDR S&P 500 ETF Trust', 'SPDR S&P 500 ETF'],
    ['Taiwan Semiconductor Manufacturing Company Ltd. ADR', 'Taiwan Semiconductor Mfg. Co., Ltd.'],
  ])('%s matches %s', (a, b) => {
    expect(namesMatch(a, b)).toBe(true);
    expect(namesMatch(b, a)).toBe(true);
  });

  it.each([
    ['Sears Holdings Corp (SHLD)', 'Shield Therapeutics plc'],
    ['Nowhere Holdings Class A', 'Apple Inc.'],
    ['Tesla Inc.', 'Visa Inc.'],
  ])('%s does not match %s', (a, b) => {
    expect(namesMatch(a, b)).toBe(false);
  });

  it('has nothing to compare when a name is only noise words, so it does not flag', () => {
    expect(namesMatch('The Company Inc. Class A', 'Apple Inc.')).toBe(true);
    expect(namesMatch('Apple Inc.', 'Holdings Group Ltd')).toBe(true);
    expect(namesMatch('', 'Apple Inc.')).toBe(true);
  });
});
