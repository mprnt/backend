import { PricingService } from '../../src/services/pricingService';
import { PricingRuleService } from '../../src/services/pricingRuleService';
import { scriptedDb, Rule } from '../helpers/fakeDb';

jest.mock('../../src/config/database');

const KIOSK = '55555555-5555-4555-8555-555555555555';
const ORG_A = '66666666-6666-4666-8666-666666666666';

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
          params[0] === 'A3_GLOSSY' && params[1] === 'color' ? [{ price_per_page: '12.5' }] : [],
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
      [
        'FROM shop_price_rules spr',
        (params: unknown[]) => (params[1] === 'bw' ? [{ price_per_page: '3' }] : []),
      ],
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
  const currentRates: Rule = [
    'DISTINCT ON',
    [{ paper_type_code: 'A4_GLOSSY', color_mode: 'bw', price_per_page: '3' }],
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
      currentRates,
      ['INSERT INTO shop_price_rules', []],
      ['INSERT INTO audit_logs', []],
    ]);
    const service = new PricingRuleService(db as never);

    await service.setRates(input);

    const inserts = db.sqlFor('INSERT INTO shop_price_rules');
    expect(inserts).toHaveLength(2);
    expect(inserts[0].params).toEqual([ORG_A, KIOSK, 'A4_GLOSSY', 'bw', 'single', 4, 'u1']);
    expect(inserts[1].params).toEqual([ORG_A, KIOSK, 'A3_PLAIN', 'color', 'single', 12, 'u1']);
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
          if (params[3] === 'double') return [{ price_per_page: '8' }];
          if (params[3] === 'single') return [{ price_per_page: '5' }];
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
            ? [{ price_per_page: '5' }]
            : [],
      ],
    ]);
    const service = new PricingService(db as never);

    const quote = await service.calculatePrice(doubleSettings, 10, KIOSK);

    expect(quote.pricePerPage).toBe(5);
    expect(quote.totalAmount).toBe(25);
  });
});
