import request from 'supertest';
import app from '../../src/app';
import { adminToken, useScriptedDb } from '../helpers/http';

jest.mock('../../src/config/database');

const API = '/api/v1/admin';
const OWN = 'org-own';
const PRINTER = '88888888-8888-4888-8888-888888888888';
const KIOSK = '99999999-9999-4999-8999-999999999999';

const bearer = (over: Record<string, unknown>) => `Bearer ${adminToken(over)}`;
const VIEWER = { role: 'viewer', org: OWN, perms: ['printers:read', 'pricing:read'] };
const MANAGER = {
  role: 'manager',
  org: OWN,
  perms: ['printers:read', 'printers:manage', 'pricing:read', 'shop:pricing:write'],
};

describe('shop printers and prices', () => {
  it('401 without a token', async () => {
    useScriptedDb([]);
    expect((await request(app).get(`${API}/shop/printers`)).status).toBe(401);
  });

  it("lists only the caller's shop printers", async () => {
    const db = useScriptedDb([
      [
        'FROM printers p',
        [
          {
            id: PRINTER,
            name: 'Front',
            status: 'online',
            supports_color: true,
            supports_double_sided: false,
            max_copies: 50,
            kiosk_id: KIOSK,
            kiosk_code: 'K1',
            kiosk_name: 'Library',
          },
        ],
      ],
    ]);

    const res = await request(app).get(`${API}/shop/printers`).set('Authorization', bearer(VIEWER));

    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ id: PRINTER, kioskCode: 'K1', supportsColor: true });
    expect(db.sqlFor('FROM printers p')[0].params).toEqual([OWN]);
  });

  it('a viewer cannot change a printer’s loadouts', async () => {
    useScriptedDb([]);

    const res = await request(app)
      .put(`${API}/shop/printers/${PRINTER}/loadouts`)
      .set('Authorization', bearer(VIEWER))
      .send({ paperTypeCodes: ['A4_PLAIN'] });

    expect(res.status).toBe(403);
  });

  it('a manager sets loadouts and gets the printer back', async () => {
    const db = useScriptedDb([
      ['FROM printers p', [{ id: PRINTER, organization_id: OWN }]],
      ['SELECT code FROM paper_types WHERE active', [{ code: 'A4_PLAIN' }]],
      ['SELECT paper_type_code FROM printer_paper_loadouts', []],
      ['INSERT INTO printer_paper_loadouts', []],
      ['UPDATE printer_paper_loadouts', []],
      ['INSERT INTO audit_logs', []],
      [
        'pt.code AS paper_type_code',
        [
          {
            paper_type_code: 'A4_PLAIN',
            label: 'A4 plain',
            paper_size: 'a4',
            finish: 'plain',
            enabled: true,
          },
        ],
      ],
    ]);

    const res = await request(app)
      .put(`${API}/shop/printers/${PRINTER}/loadouts`)
      .set('Authorization', bearer(MANAGER))
      .send({ paperTypeCodes: ['A4_PLAIN'] });

    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ paperTypeCode: 'A4_PLAIN', enabled: true });
    expect(db.sqlFor('COMMIT')).toHaveLength(1);
  });

  it('a loadout write for another shop’s printer is not found', async () => {
    useScriptedDb([['FROM printers p', [{ id: PRINTER, organization_id: 'someone-else' }]]]);

    const res = await request(app)
      .put(`${API}/shop/printers/${PRINTER}/loadouts`)
      .set('Authorization', bearer(MANAGER))
      .send({ paperTypeCodes: [] });

    expect(res.status).toBe(404);
  });

  it('a viewer can read the price grid but not change it', async () => {
    useScriptedDb([
      [
        'FROM paper_types',
        [{ code: 'A4_PLAIN', label: 'A4 plain', paper_size: 'a4', finish: 'plain' }],
      ],
      [
        'FROM shop_price_rules',
        [
          {
            kiosk_id: null,
            paper_type_code: 'A4_PLAIN',
            color_mode: 'bw',
            print_sides: 'single',
            min_units: 1,
            price_per_page: '2',
            effective_from: new Date('2026-01-01T00:00:00Z'),
          },
        ],
      ],
    ]);

    const read = await request(app).get(`${API}/shop/prices`).set('Authorization', bearer(VIEWER));
    expect(read.status).toBe(200);
    expect(read.body.data[0]).toMatchObject({
      paperType: 'A4_PLAIN',
      colorMode: 'bw',
      shopTiers: [{ minUnits: 1, pricePerUnit: 2 }],
      kioskTiers: [],
    });

    const write = await request(app)
      .put(`${API}/shop/prices`)
      .set('Authorization', bearer(VIEWER))
      .send({ rates: [{ paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 3 }] });
    expect(write.status).toBe(403);
  });

  it('a manager saves a rate grid in one batch and gets the grid back', async () => {
    const db = useScriptedDb([
      ['SELECT code FROM paper_types WHERE active', [{ code: 'A4_PLAIN' }, { code: 'A3_GLOSSY' }]],
      ['INSERT INTO shop_price_rules', []],
      ['INSERT INTO audit_logs', []],
      [
        'FROM paper_types',
        [{ code: 'A4_PLAIN', label: 'A4 plain', paper_size: 'a4', finish: 'plain' }],
      ],
      [
        'FROM shop_price_rules',
        [
          {
            kiosk_id: null,
            paper_type_code: 'A4_PLAIN',
            color_mode: 'bw',
            print_sides: 'single',
            min_units: 1,
            price_per_page: '3',
            effective_from: new Date('2026-01-01T00:00:00Z'),
          },
        ],
      ],
    ]);

    const res = await request(app)
      .put(`${API}/shop/prices`)
      .set('Authorization', bearer(MANAGER))
      .send({
        rates: [
          { paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: 3 },
          { paperType: 'A3_GLOSSY', colorMode: 'color', pricePerPage: 14.5 },
        ],
      });

    expect(res.status).toBe(201);
    expect(db.sqlFor('INSERT INTO shop_price_rules')).toHaveLength(2);
    expect(db.sqlFor('COMMIT')).toHaveLength(1);
  });

  it('refuses a negative price with 400 and writes nothing', async () => {
    const db = useScriptedDb([]);

    const res = await request(app)
      .put(`${API}/shop/prices`)
      .set('Authorization', bearer(MANAGER))
      .send({ rates: [{ paperType: 'A4_PLAIN', colorMode: 'bw', pricePerPage: -2 }] });

    expect(res.status).toBe(400);
    expect(db.sqlFor('INSERT INTO shop_price_rules')).toHaveLength(0);
  });
});
