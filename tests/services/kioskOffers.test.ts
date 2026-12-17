import { KioskOfferService } from '../../src/services/kioskOfferService';
import { pricingService } from '../../src/services/pricingService';
import { scriptedDb, Rule } from '../helpers/fakeDb';

jest.mock('../../src/config/database');

const KIOSK = '77777777-7777-4777-8777-777777777777';

const catalogue: Rule = [
  'FROM paper_types WHERE active',
  [
    { code: 'A4_PLAIN', label: 'A4 plain', paper_size: 'a4', finish: 'plain' },
    { code: 'A4_GLOSSY', label: 'A4 glossy', paper_size: 'a4', finish: 'glossy' },
  ],
];

/** Printer A: colour, duplex, A4 plain. Printer B: black and white only, A4 plain and glossy. */
const printers: Rule = [
  'FROM printers p',
  [
    {
      supports_color: true,
      supports_double_sided: true,
      max_copies: 50,
      paper_type_code: 'A4_PLAIN',
    },
    {
      supports_color: false,
      supports_double_sided: false,
      max_copies: 10,
      paper_type_code: 'A4_PLAIN',
    },
    {
      supports_color: false,
      supports_double_sided: false,
      max_copies: 10,
      paper_type_code: 'A4_GLOSSY',
    },
  ],
];

describe('KioskOfferService', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('getOffers', () => {
    it('offers only priced combinations a printer at the kiosk can take', async () => {
      const db = scriptedDb([catalogue, printers]);
      // Every combination is priced except A4 glossy in colour.
      jest
        .spyOn(pricingService, 'resolveTiers')
        .mockImplementation(async (code, mode) =>
          code === 'A4_GLOSSY' && mode === 'color' ? null : [{ minUnits: 1, pricePerUnit: 2 }]
        );
      const service = new KioskOfferService(db as never);

      const offers = await service.getOffers(KIOSK);

      expect(offers.map((o) => `${o.paperType}/${o.colorMode}`)).toEqual([
        'A4_PLAIN/bw',
        'A4_PLAIN/color',
        'A4_GLOSSY/bw',
      ]);
      const colour = offers.find((o) => o.paperType === 'A4_PLAIN' && o.colorMode === 'color');
      expect(colour).toMatchObject({
        doubleSided: true,
        maxCopies: 10,
        pricePerPage: 2,
        tiers: [{ minUnits: 1, pricePerUnit: 2 }],
        doubleTiers: [{ minUnits: 1, pricePerUnit: 2 }],
      });
      const glossy = offers.find((o) => o.paperType === 'A4_GLOSSY');
      expect(glossy).toMatchObject({ doubleSided: false, maxCopies: 10 });
    });

    it('offers nothing when no printer has any loadout', async () => {
      const db = scriptedDb([catalogue]);
      jest
        .spyOn(pricingService, 'resolveTiers')
        .mockResolvedValue([{ minUnits: 1, pricePerUnit: 2 }]);
      const service = new KioskOfferService(db as never);

      await expect(service.getOffers(KIOSK)).resolves.toEqual([]);
    });
  });

  describe('assertProducible', () => {
    const base = {
      paperType: 'A4_PLAIN',
      paperSize: 'a4' as const,
      colorMode: 'color' as const,
      printSides: 'single' as const,
      copies: 1,
    };

    it('accepts a configuration a printer can produce exactly', async () => {
      const db = scriptedDb([printers]);
      const service = new KioskOfferService(db as never);

      await expect(
        service.assertProducible(db.client as never, KIOSK, base)
      ).resolves.toBeUndefined();
    });

    it('refuses colour when only black-and-white printers have the paper', async () => {
      const db = scriptedDb([
        [
          'FROM printers p',
          [
            {
              supports_color: false,
              supports_double_sided: true,
              max_copies: 50,
              paper_type_code: 'A4_GLOSSY',
            },
          ],
        ],
      ]);
      const service = new KioskOfferService(db as never);

      await expect(
        service.assertProducible(db.client as never, KIOSK, { ...base, paperType: 'A4_GLOSSY' })
      ).rejects.toMatchObject({ statusCode: 422, code: 'CONFIGURATION_NOT_AVAILABLE' });
    });

    it('refuses duplex and copies beyond what the printer allows', async () => {
      const db = scriptedDb([
        [
          'FROM printers p',
          [
            {
              supports_color: true,
              supports_double_sided: false,
              max_copies: 5,
              paper_type_code: 'A4_PLAIN',
            },
          ],
        ],
      ]);
      const service = new KioskOfferService(db as never);

      await expect(
        service.assertProducible(db.client as never, KIOSK, { ...base, printSides: 'double' })
      ).rejects.toMatchObject({ code: 'CONFIGURATION_NOT_AVAILABLE' });
      await expect(
        service.assertProducible(db.client as never, KIOSK, { ...base, copies: 6 })
      ).rejects.toMatchObject({ code: 'CONFIGURATION_NOT_AVAILABLE' });
    });
  });
});
