// Run only with a disposable PostgreSQL socket. No mail, real tokens or external identity calls.
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const { DataSource } = require('typeorm');
const { User, Permission, Role, VerifyStatus } = require('../src/user/user-entity');
const { Booking } = require('../src/booking/entities/booking.entity');
const { LegalDispute } = require('../src/legal-dispute/legal-dispute.entity');
const { Order } = require('../src/order/entities/order.entity');
const { Offer } = require('../src/offer/offer-entity');
const { AuthService } = require('../src/auth/auth.service');
const { UserService } = require('../src/user/user.service');
const { ProviderService } = require('../src/provider/provider.service');

const host = process.env.REGISTRATION_TEST_SOCKET;
assert.match(host || '', /^\/tmp\/[a-zA-Z0-9._-]+$/);
const schema = 'registration_test_' + process.pid;
const db = new DataSource({
  type: 'postgres', host, username: process.env.USER, database: 'postgres',
  schema, extra: { options: '-c search_path=' + schema + ',public' },
  entities: [User, Permission, Booking, LegalDispute, Order, Offer],
});

async function check() {
  await db.initialize();
  try {
    await db.query('CREATE SCHEMA ' + schema);
    await db.synchronize();
    const users = db.getRepository(User);
    const accounts = Object.assign(Object.create(UserService.prototype), { userRepository: users });
    const sent = new Map();
    const auth = new AuthService(accounts, { sign: () => 'test' }, { get: () => ({}) },
      { sendOtp: async ({email}, code) => sent.set(email, code) }, { create: async () => {} });
    const providers = new ProviderService(users, {}, {}, db, { findOne: async () => null });
    const destinations = ['legal', 'marketing', 'services', 'individual', 'office'];
    const results = await Promise.allSettled(Array.from({ length: 30 }, async (_, index) => {
      const email = 'signup-' + index + '@example.invalid';
      await auth.register({ firstName: 'Test', email, role: Role.ADMIN });
      const before = await users.findOneByOrFail({ email });
      assert.equal(before.isActive, false);
      const {user} = await auth.verifyOtp(email, sent.get(email));
      assert.equal(user.role, Role.VIEWER);
      assert.equal(user.isActive, true);
      await assert.rejects(auth.verifyOtp(email, sent.get(email)), /otp_not_set/);
      const destination = destinations[index % destinations.length];
      if (['individual', 'office'].includes(destination)) {
        const office = destination === 'office';
        await accounts.updateUserDetails(user.id, { brokerType: destination,
          ...(office ? { commercialRegistrationNumber: String(1000000000 + index) } : {}) });
        const application = await accounts.submitLicenseApplication(user.id, {
          requestedRole: Role.BROKER, falLicenseNumber: String(2000000000 + index),
        });
        assert.equal(application.agentVerificationStatus, VerifyStatus.PENDING);
        assert.equal(application.requestedRole, Role.BROKER);
        assert.equal(application.brokerType, destination);
      } else {
        const general = destination === 'services';
        const profile = await providers.apply(user.id, {
          kind: 'general', destination, city: 'الرياض', deliveryModes: ['online'],
          requestedCategories: general ? ['postPurchase'] : [],
          requestedServices: general ? [{ category: 'postPurchase', service: 'الغاز' }] : [],
        });
        assert.equal(profile.status, 'pending');
        assert.equal(profile.destination, destination);
        assert.deepEqual(profile.services, []);
      }
      const saved = await users.findOneByOrFail({ email });
      assert.equal(saved.role, Role.VIEWER);
      assert.equal(saved.otp, null);
    }));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    assert.equal(await users.count(), 30);
    assert.equal(sent.size, 30);
    console.log('PASS 30 concurrent registrations, single-use OTP, 5 application paths and role retention');
  } finally {
    await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await db.destroy();
  }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
