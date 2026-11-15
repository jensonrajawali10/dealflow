import { expect, it } from 'vitest';
import { reasonLabel } from '../../src/admin/reasons';

it('labels the name-mismatch reason in plain language and spaces out the others', () => {
  expect(reasonLabel('asset_name_mismatch')).toBe("The company name in the filing does not match the ticker's current company");
  expect(reasonLabel('unresolved_asset')).toBe('unresolved asset');
});
