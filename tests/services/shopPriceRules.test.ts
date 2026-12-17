import { PricingService } from '../../src/services/pricingService';
import { PricingRuleService } from '../../src/services/pricingRuleService';
import { scriptedDb, Rule } from '../helpers/fakeDb';

jest.mock('../../src/config/database');

const KIOSK = '55555555-5555-4555-8555-555555555555';
const ORG_A = '66666666-6666-4666-8666-666666666666';

/** One stored band, as the rule query returns it: a kiosk-level band starting at `minUnits`. */
const band = (price: string, minUnits = 1, scope = 'kiosk') => ({
  scope,
  effective_from: new Date('2026-01-01T00:00:00Z'),
  min_units: minUnits,
  price_per_page: price,
});

const legacyPriceList: Rule = [
  'FROM price_lists',
  [{ id: 'pl1', bw_per_page: '2', color_per_page: '5', min_charge: '0', source: 'platform' }],
];

const baseSettings = {
  colorMode: 'color' as const,
  copies: 1,
  pageRange: 'all' as const,
  printSides: 'single' as const,
  orientation: 'portrait' as const,
};

describe('per paper type pricing', () => {
  it('prices a job at the rule for its paper type and colour', async () => {
    const db = scriptedDb([
      legacyPriceList,
      [
        'FROM shop_price_rules spr',
        (params: unknown[]) =>
          params[0] === 'A3_GLOSSY' && params[1] === 'color' ? [band('12.5')] : [],
      ],
    ]);
    const service = new PricingService(db as never);

    const quote = await service.calculatePrice(
      { ...baseSettings, paperType: 'A3_GLOSSY' },
      10,
      KIOSK
    );

    expect(quote.pricePerPage).toBe(12.5);
    expect(quote.totalAmount).toBe(125);
    const rateQuery = db.sqlFor('FROM shop_price_rules spr')[0];
    expect(rateQuery.params).toEqual(['A3_GLOSSY', 'color', KIOSK, 'single']);
  });

  it('refuses a paper type that has no price at any scope', async () => {
    const db = scriptedDb([legacyPriceList]);
    const service = new PricingService(db as never);

    await expect(
      service.calculatePrice({ ...baseSettings, paperType: 'A3_GLOSSY' }, 10, KIOSK)
    ).rejects.toMatchObject({ statusCode: 400, code: 'PRICE_NOT_AVAILABLE' });
  });

  it('a rule for one colour does not price the other', async () => {
    const db = scriptedDb([
      legacyPriceList,
      ['FROM shop_price_rules spr', (params: unknown[]) => (params[1] === 'bw' ? [band('3')] : [])],
    ]);
    const service = new PricingService(db as never);

    await expect(
      service.calculatePrice(
        { ...baseSettings, colorMode: 'color', paperType: 'A4_PLAIN' },
        1,
        KIOSK
      )
    ).rejects.toMatchObject({ code: 'PRICE_NOT_AVAILABLE' });
  });
});

describe('PricingRuleService.setRates', () => {
  const ownedKiosk: Rule = ['SELECT 1 FROM kiosks', [{ '?column?': 1 }]];
  const activeTypes: Rule = [
    'SELECT code FROM paper_types',
    (params: unknown[]) =>
      (params[0] as string[]).filter((c) => c !== 'LETTER_PLAIN').map((code) => ({ code })),
  ];

  const input = {
    organizationId: ORG_A,
    kioskId: KIOSK,
    rates: [
      { paperType: 'A4_GLOSSY', colorMode: 'bw' as const, pricePerPage: 4 },
      { paperType: 'A3_PLAIN', colorMode: 'color' as const, pricePerPage: 12 },
    ],
    actor: { id: 'u1', scope: 'shop' as const },
  };

  it('appends one rule per rate and audits the whole change once', async () => {
    const db = scriptedDb([
      activeTypes,
      ownedKiosk,
      ['INSERT INTO shop_price_rules', []],
      ['INSERT INTO audit_logs', []],
    ]);
    const service = new PricingRuleService(db as never);

    await service.setRates(input);

    const inserts = db.sqlFor('INSERT INTO shop_price_rules');
    expect(inserts).toHaveLength(2);
    expect(inserts[0].params).toEqual([ORG_A, KIOSK, 'A4_GLOSSY', 'bw', 'single', 1, 4, 'u1']);
    expect(inserts[1].params).toEqual([ORG_A, KIOSK, 'A3_PLAIN', 'color', 'single', 1, 12, 'u1']);
    expect(db.sqlFor('INSERT INTO audit_logs')).toHaveLength(1);
    expect(db.sqlFor('COMMIT')).toHaveLength(1);
  });

  it('refuses a retired paper type and writes nothing', async () => {
    const db = scriptedDb([activeTypes]);
    const service = new PricingRuleService(db as never);

    await expect(
      service.setRates({
        ...input,
        rates: [{ paperType: 'LETTER_PLAIN', colorMode: 'bw', pricePerPage: 2 }],
      })
    ).rejects.toMatchObject({ code: 'PAPER_TYPE_NOT_AVAILABLE' });
    expect(db.sqlFor('INSERT INTO shop_price_rules')).toHaveLength(0);
    expect(db.sqlFor('ROLLBACK')).toHaveLength(1);
  });

  it('refuses a kiosk that belongs to another shop', async () => {
    const db = scriptedDb([activeTypes, ['SELECT 1 FROM kiosks', []]]);
    const service = new PricingRuleService(db as never);

    await expect(service.setRates(input)).rejects.toMatchObject({ statusCode: 404 });
    expect(db.sqlFor('INSERT INTO shop_price_rules')).toHaveLength(0);
  });

  it('refuses a negative or absurd price before touching the database', async () => {
    const db = scriptedDb([]);
    const service = new PricingRuleService(db as never);

    await expect(
      service.setRates({
        ...input,
        rates: [{ paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: -1 }],
      })
    ).rejects.toMatchObject({ code: 'INVALID_PRICE' });
    await expect(
      service.setRates({
        ...input,
        rates: [{ paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 50000 }],
      })
    ).rejects.toMatchObject({ code: 'INVALID_PRICE' });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('double-sided pricing', () => {
  const doubleSettings = {
    ...baseSettings,
    colorMode: 'bw' as const,
    printSides: 'double' as const,
    paperType: 'A4_PLAIN',
  };

  it('charges a double-sided sheet at its own sheet price, not two single pages', async () => {
    // Single-sided A4 B&W is 5 a page, double-sided is 8 a sheet. Ten pages double-sided
    // is five sheets: 5 x 8 = 40, where it would have been 5 x 10 = 50 at the page price.
    const db = scriptedDb([
      legacyPriceList,
      [
        'FROM shop_price_rules spr',
        (params: unknown[]) => {
          if (params[0] !== 'A4_PLAIN' || params[1] !== 'bw') return [];
          if (params[3] === 'double') return [band('8')];
          if (params[3] === 'single') return [band('5')];
          return [];
        },
      ],
    ]);
    const service = new PricingService(db as never);

    const quote = await service.calculatePrice(doubleSettings, 10, KIOSK);

    expect(quote.pricePerPage).toBe(8);
    expect(quote.physicalPages).toBe(5);
    expect(quote.totalAmount).toBe(40);
    expect(quote.breakdown.printSides).toBe('double');
  });

  it('charges the single-sided rate for a double-sided sheet with no double-sided price', async () => {
    const db = scriptedDb([
      legacyPriceList,
      [
        'FROM shop_price_rules spr',
        (params: unknown[]) =>
          params[0] === 'A4_PLAIN' && params[1] === 'bw' && params[3] === 'single'
            ? [band('5')]
            : [],
      ],
    ]);
    const service = new PricingService(db as never);

    const quote = await service.calculatePrice(doubleSettings, 10, KIOSK);

    expect(quote.pricePerPage).toBe(5);
    expect(quote.totalAmount).toBe(25);
  });
});

describe('price bands: cliff pricing', () => {
  // A4 plain B&W, one side: 2 a page from the first page, 1 a page from the 10th unit.
  const bwBands = [band('2', 1), band('1', 10)];
  const bwSettings = { ...baseSettings, colorMode: 'bw' as const, paperType: 'A4_PLAIN' };

  const serviceWith = (bands: ReturnType<typeof band>[]) => {
    const db = scriptedDb([
      legacyPriceList,
      ['FROM shop_price_rules spr', (params: unknown[]) => (params[3] === 'single' ? bands : [])],
    ]);
    return new PricingService(db as never);
  };

  it('a job under the threshold pays the first band on every page', async () => {
    const quote = await serviceWith(bwBands).calculatePrice(bwSettings, 5, KIOSK);
    expect(quote.pricePerPage).toBe(2);
    expect(quote.totalAmount).toBe(10);
  });

  it('a job that reaches the threshold pays the lower band on every page, not just the extra', async () => {
    const quote = await serviceWith(bwBands).calculatePrice(bwSettings, 10, KIOSK);
    expect(quote.pricePerPage).toBe(1);
    expect(quote.totalAmount).toBe(10);
    expect(quote.breakdown.tiers).toEqual([
      { minUnits: 1, pricePerUnit: 2 },
      { minUnits: 10, pricePerUnit: 1 },
    ]);
  });

  it('counts units across copies: 5 pages x 2 copies reaches the 10-unit band', async () => {
    const quote = await serviceWith(bwBands).calculatePrice({ ...bwSettings, copies: 2 }, 5, KIOSK);
    expect(quote.totalPages).toBe(10);
    expect(quote.pricePerPage).toBe(1);
    expect(quote.totalAmount).toBe(10);
  });

  it('a double-sided job counts sheets, so 10 pages is 5 sheets and stays in the first band', async () => {
    const doubleBands = [band('3', 1), band('2', 8)];
    const quote = await serviceWith(doubleBands).calculatePrice(
      { ...bwSettings, printSides: 'double' },
      10,
      KIOSK
    );
    expect(quote.physicalPages).toBe(5);
    expect(quote.pricePerPage).toBe(3);
    expect(quote.totalAmount).toBe(15);
    expect(quote.breakdown.unit).toBe('sheet');
  });

  it('a double-sided job of 16 pages is 8 sheets and reaches the 8-sheet band', async () => {
    const doubleBands = [band('3', 1), band('2', 8)];
    const quote = await serviceWith(doubleBands).calculatePrice(
      { ...bwSettings, printSides: 'double' },
      16,
      KIOSK
    );
    expect(quote.pricePerPage).toBe(2);
    expect(quote.totalAmount).toBe(16);
  });

  it('a set that is not priced is refused as not offered', async () => {
    await expect(serviceWith([]).calculatePrice(bwSettings, 5, KIOSK)).rejects.toMatchObject({
      code: 'PRICE_NOT_AVAILABLE',
    });
  });
});

describe('price bands: saving', () => {
  const ownedKiosk: Rule = ['SELECT 1 FROM kiosks', [{ '?column?': 1 }]];
  const activeTypes: Rule = [
    'SELECT code FROM paper_types',
    (params: unknown[]) => (params[0] as string[]).map((code) => ({ code })),
  ];

  it('writes every band of a set with its start, under one effective time', async () => {
    const db = scriptedDb([
      activeTypes,
      ownedKiosk,
      ['INSERT INTO shop_price_rules', []],
      ['INSERT INTO audit_logs', []],
    ]);
    const service = new PricingRuleService(db as never);

    await service.setRates({
      organizationId: ORG_A,
      kioskId: null,
      rates: [
        { paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 2, minUnits: 1 },
        { paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 1, minUnits: 10 },
      ],
      actor: { id: 'u1', scope: 'shop' },
    });

    const inserts = db.sqlFor('INSERT INTO shop_price_rules');
    expect(inserts.map((i) => i.params[5])).toEqual([1, 10]);
    expect(inserts.map((i) => i.params[6])).toEqual([2, 1]);
  });

  it('refuses a set whose first band does not start at 1, and writes nothing', async () => {
    const db = scriptedDb([]);
    const service = new PricingRuleService(db as never);

    await expect(
      service.setRates({
        organizationId: ORG_A,
        kioskId: null,
        rates: [{ paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 1, minUnits: 10 }],
        actor: { id: 'u1', scope: 'shop' },
      })
    ).rejects.toMatchObject({ code: 'INVALID_PRICE' });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('refuses two bands that start at the same unit', async () => {
    const db = scriptedDb([]);
    const service = new PricingRuleService(db as never);

    await expect(
      service.setRates({
        organizationId: ORG_A,
        kioskId: null,
        rates: [
          { paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 2, minUnits: 1 },
          { paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 1, minUnits: 1 },
        ],
        actor: { id: 'u1', scope: 'shop' },
      })
    ).rejects.toMatchObject({ code: 'INVALID_PRICE' });
  });
});
