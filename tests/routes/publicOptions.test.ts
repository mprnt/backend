import request from 'supertest';
import app from '../../src/app';
import { pricingService } from '../../src/services/pricingService';
import { useScriptedDb } from '../helpers/http';

jest.mock('../../src/config/database');

const API = '/api/v1';
const KIOSK_ROW = { id: 'kiosk-uuid-1', kiosk_id: 'K1', status: 'active' };

afterEach(() => jest.restoreAllMocks());

describe('GET /public/options', () => {
  it('lists only what a printer at the kiosk can produce, with prices', async () => {
    useScriptedDb([
      ['WHERE kiosk_id', [KIOSK_ROW]],
      [
        'FROM paper_types WHERE active',
        [{ code: 'A4_PLAIN', label: 'A4 plain', paper_size: 'a4', finish: 'plain' }],
      ],
      [
        'FROM printers p',
        [
          {
            supports_color: false,
            supports_double_sided: true,
            max_copies: 20,
            paper_type_code: 'A4_PLAIN',
          },
        ],
      ],
      [
        'FROM price_lists pl',
        [{ id: 'pl1', bw_per_page: '2', color_per_page: '5', min_charge: '1', source: 'platform' }],
      ],
      ['organizations o', [{ cash_enabled: true, cash_max_amount: '500' }]],
    ]);
    jest
      .spyOn(pricingService, 'resolveTiers')
      .mockImplementation(async (_code, mode) =>
        mode === 'bw' ? [{ minUnits: 1, pricePerUnit: 2 }] : null
      );

    const res = await request(app).get(`${API}/public/options?kioskId=K1`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      kioskId: 'K1',
      currency: 'INR',
      minCharge: 1,
      options: [
        {
          paperType: 'A4_PLAIN',
          label: 'A4 plain',
          paperSize: 'a4',
          finish: 'plain',
          colorMode: 'bw',
          pricePerPage: 2,
          doublePricePerSheet: 2,
          tiers: [{ minUnits: 1, pricePerUnit: 2 }],
          doubleTiers: [{ minUnits: 1, pricePerUnit: 2 }],
          doubleSided: true,
          maxCopies: 10,
        },
      ],
      cash: { enabled: true, maxAmount: 500 },
    });
  });

  it('an unknown or inactive kiosk gets no options', async () => {
    useScriptedDb([['WHERE kiosk_id', [{ ...KIOSK_ROW, status: 'maintenance' }]]]);

    const res = await request(app).get(`${API}/public/options?kioskId=K1`);

    expect(res.status).toBe(200);
    expect(res.body.data.options).toEqual([]);
  });
});
