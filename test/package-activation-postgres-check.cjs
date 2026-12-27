// Run only against a disposable local PostgreSQL instance through a private socket.
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { DataSource } = require('typeorm');
const { readFileSync } = require('node:fs');
const { User, Permission, Role } = require('../src/user/user-entity');
const { Booking } = require('../src/booking/entities/booking.entity');
const { LegalDispute } = require('../src/legal-dispute/legal-dispute.entity');
const { Order } = require('../src/order/entities/order.entity');
const { Offer } = require('../src/offer/offer-entity');
const { Property } = require('../src/property/entities/property.entity');
const { Unit } = require('../src/property/entities/unit.entity');
const { Lease } = require('../src/property/entities/lease.entity');
const { TenantProfile } = require('../src/property/entities/tenant-profile.entity');
const { SubscriptionService } = require('../src/subscription/subscription.service');
const { Subscription, SubscriptionType, SubscriptionStatus } = require('../src/subscription/subscription.entity');
const { ManagementPackage } = require('../src/subscription/management-package/management-package.entity');
const { ManagementPackageService } = require('../src/subscription/management-package/management-package.service');

const host = process.env.PACKAGE_TEST_SOCKET;
assert.match(host || '', /^\/tmp\/[a-zA-Z0-9._-]+$/);
const schema = 'package_test_' + process.pid;
const db = new DataSource({
  type: 'postgres', host, username: process.env.USER, database: 'postgres',
  schema, extra: { options: '-c search_path=' + schema + ',public' },
  entities: [User, Permission, Booking, LegalDispute, Order, Offer, Property, Unit, Lease, TenantProfile, Subscription, ManagementPackage],
});

async function run() {
  await db.initialize();
  try {
    await db.query('CREATE SCHEMA ' + schema);
    await db.synchronize();
    await db.query('ALTER TABLE management_packages DROP "isFree", DROP "durationDays"');
    await db.query('ALTER TABLE subscriptions DROP "durationDays", ALTER COLUMN "paymentMethod" SET NOT NULL');
    const migration = readFileSync('migrations/20261226-free-package-periods.sql', 'utf8');
    await db.query(migration);
    await db.query(migration);
    const users = db.getRepository(User);
    const packages = new ManagementPackageService(db.getRepository(ManagementPackage));
    const subscriptions = db.getRepository(Subscription);
    const service = new SubscriptionService(subscriptions, users, db.getRepository(Property), db.getRepository(Unit), packages, {});
    const broker = () => users.save({ role: Role.BROKER, firstName: 'Test', isActive: true, nafathVerifiedAt: new Date(), agentVerificationStatus: 'verified' });
    const { id } = await broker();
    const plan = await packages.create({ name: 'Broker', administrations: ['admin.dept.offers'], monthlyPrice: 0, yearlyPrice: 900, durationDays: 14 });
    const request = { packageId: plan.id, subscriptionType: SubscriptionType.MONTHLY, startDate: new Date() };
    const results = await Promise.all(Array.from({ length: 8 }, () => service.create(id, request)));
    assert.equal(new Set(results.map(row => row.id)).size, 1);
    assert.equal(await subscriptions.count(), 1);
    const [active] = await service.findActiveSubscriptions(id);
    assert.equal(Number(active.amount), 0);
    assert.equal(active.paymentMethod, null);
    assert.equal(active.paidAt, null);
    assert.equal(new Date(active.endDate) - new Date(active.startDate), 14 * 86400000);
    assert.equal((await service.getSubscriptionStatus(id)).active, true);
    assert.ok((await users.findOneByOrFail({ id })).departments.includes('offers'));
    const customer = await broker();
    const paid = { ...request, subscriptionType: SubscriptionType.YEARLY, amount: 0, noExpiry: true };
    await assert.rejects(service.create(customer.id, { ...paid, freePeriodDays: 15 }), { status: 403 });
    const pending = await service.create(customer.id, paid);
    assert.equal(Number(pending.amount), 900);
    assert.equal(pending.status, SubscriptionStatus.PENDING);
    assert.equal((await service.getSubscriptionStatus(customer.id)).active, false);
    const grant = await service.create(customer.id, { ...paid, freePeriodDays: 15 }, true);
    assert.equal(grant.status, SubscriptionStatus.ACTIVE);
    assert.equal(grant.durationDays, 15);
    assert.equal(grant.noExpiry, false);
    assert.equal(Number((await packages.findOne(plan.id)).yearlyPrice), 900);
    await packages.makeAllFree();
    const free = await service.create((await broker()).id, paid);
    assert.equal(Number(free.amount), 0);
    assert.equal(free.status, SubscriptionStatus.ACTIVE);
    console.log('PASS migrations, concurrent activation, entitlement, paid pricing, individual grant and bulk free switch');
  } finally {
    await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await db.destroy();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
