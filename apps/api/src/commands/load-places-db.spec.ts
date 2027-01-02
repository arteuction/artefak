import { existsSync, readFileSync } from 'node:fs';
import { PrismaService } from '../prisma.service';
import { type Places, loadPlaces, placeSlug } from './load-places';

const places: Places = JSON.parse(readFileSync('data/bg-geo.json', 'utf8'));
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

it('gives places the addresses that Laravel gives them', () => {
  const same = {
    'Бургас': 'burgas', 'Айтос-BGS': 'aitos-bgs', 'Пещерско-56321': 'peshhersko-56321', 'Черни връх-80916': 'cerni-vriex-80916', 'Синьо камене-66585': 'sinyo-kamene-66585',
    'Дрянковец-23889': 'driankovec-23889', 'Гюльовца-18469': 'giulyovca-18469', 'Екзарх Антимово-27169': 'ekzarx-antimovo-27169',
  };
  expect(Object.fromEntries(Object.keys(same).map((name) => [name, placeSlug(name)]))).toEqual(same);
});

const LARAVEL = '../../database/data/bg-geo.json';
(existsSync(LARAVEL) ? it : it.skip)('has the same places as Laravel', () => { expect(places).toEqual(JSON.parse(readFileSync(LARAVEL, 'utf8'))); });

describeDb('load-places on MariaDB', () => {
  let db: PrismaService;
  beforeAll(async () => {
    db = new PrismaService();
    const [{ name }] = await db.$queryRaw<{ name: string }[]>`SELECT DATABASE() AS name`;
    if (name !== 'arteuction_test') throw new Error(`Refusing to write to database "${name}"`);
  });
  afterAll(() => db.$disconnect());

  it('fills empty tables once', async () => {
    const undo = new Error('undo');
    await expect(db.$transaction(async (tx) => {
      // Rows of other tests are put aside, and everything is taken back at the end.
      await tx.$executeRaw`SET FOREIGN_KEY_CHECKS = 0`;
      try {
        for (const table of ['geo_localities', 'geo_municipalities', 'geo_regions'] as const) await (tx[table] as any).deleteMany();
        expect(await loadPlaces(tx, places)).toBe(5256);
        expect([await tx.geo_regions.count(), await tx.geo_municipalities.count()]).toEqual([28, 265]);
        expect(await tx.geo_localities.findUnique({ where: { ekatte: '00151' }, include: { geo_municipalities: { include: { geo_regions: true } } } })).toMatchObject({
          name: 'Айтос', slug: 'aitos-00151', type: 'town', geo_municipalities: { code: 'BGS01', slug: 'aitos-bgs', geo_regions: { name: 'Бургас', slug: 'burgas' } },
        });
        expect(await loadPlaces(tx, places)).toBeNull();
        expect(await tx.geo_localities.count()).toBe(5256);
      } finally {
        await tx.$executeRaw`SET FOREIGN_KEY_CHECKS = 1`;
      }
      throw undo;
    }, { timeout: 60_000 })).rejects.toBe(undo);
  }, 70_000);
});
