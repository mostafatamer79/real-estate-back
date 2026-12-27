// OFFER_TEST_SOCKET must point to a private disposable local PostgreSQL socket.
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { DataSource } = require('typeorm');
const { ValidationPipe } = require('@nestjs/common');
const { Reflector } = require('@nestjs/core');
const { User, Permission, Role } = require('../src/user/user-entity');
const { Booking } = require('../src/booking/entities/booking.entity');
const { LegalDispute } = require('../src/legal-dispute/legal-dispute.entity');
const { Order } = require('../src/order/entities/order.entity');
const { Offer } = require('../src/offer/offer-entity');
const { CreateOfferDto } = require('../src/offer/create-offer.dto');
const { OffersService } = require('../src/offer/offers.service');
const { OffersController } = require('../src/offer/offers.controller');
const { IdentityVerificationGuard } = require('../src/common/guards/identity-verification.guard');
const { DepartmentsGuard } = require('../src/common/guards/departments.guard');
const { SubscriptionGuard } = require('../src/common/guards/subscription.guard');

const host = process.env.OFFER_TEST_SOCKET;
assert.match(host || '', /^\/tmp\/[a-zA-Z0-9._-]+$/);
const schema = 'offers_test_' + process.pid;
const db = new DataSource({
  type: 'postgres', host, username: process.env.USER, database: 'postgres',
  schema, extra: { options: '-c search_path=' + schema + ',public' },
  entities: [User, Permission, Booking, LegalDispute, Order, Offer],
});

async function check() {
  const cwd = process.cwd();
  const working = await mkdtemp('/tmp/offer-uploads-');
  await db.initialize();
  try {
    process.chdir(working);
    await db.query('CREATE SCHEMA ' + schema);
    await db.synchronize();
    const users = db.getRepository(User);
    const settings = { findOne: async () => null };
    const service = new OffersService(db.getRepository(Offer), null, null, null, null, null, users, settings);
    const controller = new OffersController(service);
    const broker = await users.save({
      role: Role.BROKER, isActive: true, firstName: 'Test', otp: 'private', email: 'private@example.invalid',
      nafathVerifiedAt: new Date(), agentVerificationStatus: 'verified',
    });
    const other = await users.save({ role: Role.USER, isActive: true });
    const admin = { role: Role.ADMIN };
    const reflector = new Reflector();
    const guards = [
      new IdentityVerificationGuard(reflector), new DepartmentsGuard(reflector, settings),
      new SubscriptionGuard(reflector, { getSubscriptionStatus: async () => ({ active: true }) }, settings),
    ];
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true } });
    async function post(user, data = {}) {
      const request = { user, method: 'POST' };
      const context = { getHandler: () => controller.create, getClass: () => OffersController,
        switchToHttp: () => ({ getRequest: () => request }) };
      for (const guard of guards) assert(await guard.canActivate(context));
      const dto = await pipe.transform({
        propertyType: 'Villa', dealType: 'sale', price: 300, area: 100, city: 'Test',
        neighborhood: 'Sample', propertyAge: 'new', direction: 'north', deedType: 'test',
        propertyCondition: 'new', status: 'published', ...data,
      }, { type: 'body', metatype: CreateOfferDto });
      return controller.create(dto, request);
    }
    const forbidden = { status: 403 };
    await assert.rejects(post(other), forbidden);
    await assert.rejects(post({ ...broker, departmentPermissions: { offers: 'none' } }), forbidden);
    await assert.rejects(post(broker, { isActive: true }), { status: 400 });
    await assert.rejects(post(broker, { dealType: undefined }), { status: 400 });
    await assert.rejects(post({ ...broker, verifyStatus: 'pending' }), forbidden);
    await assert.rejects(post({ ...broker, licenseExpired: true }), forbidden);
    const listing = await post(broker, { userId: other.id, clientPhone: 'private', checkImage: 'private', propertyDocuments: ['private'] });
    assert.equal(listing.userId, broker.id);
    const draft = await post(broker, { status: 'draft' });
    const legacy = await post(admin, { status: 'active' });
    const expected = [legacy.id, listing.id].sort();
    for (const user of [undefined, other, broker]) {
      assert.deepEqual((await controller.findAll({ user }, {})).map(o => o.id).sort(), expected);
      assert.deepEqual((await controller.search({ user }, 'Test')).map(o => o.id).sort(), expected);
      assert.deepEqual(await controller.findAll({ user }, { isActive: 'false' }), []);
    }
    assert.deepEqual(await controller.findAll({}, { status: 'draft' }), []);
    assert.equal((await controller.findAll({ user: admin }, { isActive: 'true' })).length, 2);
    const detail = await controller.findOne(listing.id, {});
    assert.equal(detail.user.firstName, 'Test');
    assert(!JSON.stringify(detail).includes('private'));
    await assert.rejects(controller.findOne(draft.id, { user: other }), { status: 404 });
    assert.equal((await controller.findOne(draft.id, { user: broker })).id, draft.id);
    assert.equal((await controller.findMyOffers({ user: { ...broker, userId: broker.id } })).length, 2);
    assert.equal((await controller.findAll({ user: admin }, {})).length, 3);
    await assert.rejects(post({ ...broker, departmentPermissions: { offers: 'view' } }), forbidden);
    await assert.rejects(service.update(listing.id, { userId: other.id }, broker), forbidden);
    await assert.rejects(service.update(listing.id, { city: 'changed' }, { ...broker, id: other.id }), forbidden);
    await service.update(listing.id, { price: 600 }, broker);
    assert.equal(Number((await controller.findOne(listing.id, {})).price), 600);
    const photo = { mimetype: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') };
    const uploaded = await controller.uploadMedia(listing.id, [photo], { user: broker });
    const name = uploaded.mediaFiles[0].split('/').at(-1);
    let received;
    const response = { sendFile: path => { received = path; } };
    await controller.media(listing.id, name, {}, response);
    assert.deepEqual(await readFile(received), photo.buffer);
    await service.updateStatus(listing.id, 'paused', admin);
    await assert.rejects(controller.media(listing.id, name, {}, response), { status: 404 });
    await assert.rejects(service.updateStatus(listing.id, 'published', broker), forbidden);
    await assert.rejects(service.update(listing.id, { status: 'published' }, broker), forbidden);
    await assert.rejects(controller.findOne(listing.id, {}), { status: 404 });
    await service.setActive(legacy.id, false, admin);
    assert.deepEqual(await controller.search({}, 'Test'), []);
    assert.deepEqual(await controller.findAll({}, {}), []);
    await service.updateStatus(draft.id, 'published', broker);
    assert.equal((await controller.findOne(draft.id, {})).id, draft.id);
    console.log('PASS offer permissions, publication, discovery, privacy and moderation');
  } finally {
    process.chdir(cwd);
    await rm(working, { recursive: true, force: true });
    await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await db.destroy();
  }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
