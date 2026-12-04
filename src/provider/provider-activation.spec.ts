import {
  computeActivationState,
  markProviderIdentityVerified,
} from './provider-activation';
import { ProviderService } from './provider.service';
import { ProviderController } from './provider.controller';
import { ALLOW_UNVERIFIED_KEY } from '../common/decorators/allow-unverified.decorator';
import type { ProviderProfile } from './provider-profile';

const profile: ProviderProfile = {
  onboardingVersion: 2,
  applicationId: 'app-1',
  destination: 'marketing',
  invitationId: 'invite',
  invitedBy: 'admin',
  status: 'pending',
  kind: 'general',
  city: 'الرياض',
  requestedCategories: [],
  categories: [],
  deliveryModes: ['online'],
  submittedAt: new Date().toISOString(),
};

describe('provider identity verification and readiness states', () => {
  it('marks identityVerified without auto-approving pending applications', () => {
    expect(markProviderIdentityVerified(null)).toBeNull();
    expect(markProviderIdentityVerified(profile)).toMatchObject({
      status: 'pending',
      categories: [],
      identityVerified: true,
    });
  });

  it('requires review, real Nafath, active non-archived account, and paid fee for v2 while keeping legacy approved intact', () => {
    expect(computeActivationState(profile, { isActive: true, nafathVerifiedAt: new Date() })).toBe('pending_review');
    expect(
      computeActivationState(
        { ...profile, status: 'approved' },
        { isActive: true, nafathVerifiedAt: null },
      ),
    ).toBe('identity_required');
    expect(
      computeActivationState(
        { ...profile, status: 'approved', activationFee: 100 },
        { isActive: true, nafathVerifiedAt: new Date() },
        false,
      ),
    ).toBe('payment_required');
    expect(
      computeActivationState(
        { ...profile, status: 'approved', activationFee: 100, activationPaidAt: new Date().toISOString() },
        { isActive: true, nafathVerifiedAt: new Date() },
        true,
      ),
    ).toBe('active');
    expect(
      computeActivationState(
        { ...profile, status: 'approved', archivedAt: '2026-01-01' },
        { isActive: true, nafathVerifiedAt: new Date() },
      ),
    ).toBe('suspended');
    expect(
      computeActivationState(
        { ...profile, status: 'rejected' },
        { isActive: true, nafathVerifiedAt: new Date() },
      ),
    ).toBe('rejected');

    // Legacy approved provider without onboardingVersion=2 remains active.
    expect(
      computeActivationState(
        { ...profile, onboardingVersion: undefined, status: 'approved', categories: ['postPurchase'] },
        { isActive: true, nafathVerifiedAt: null },
      ),
    ).toBe('active');
  });

  it('allows registration before verification but still gates provider business writes', () => {
    expect(Reflect.getMetadata(ALLOW_UNVERIFIED_KEY, ProviderController.prototype.apply)).toBe(true);
    expect(Reflect.getMetadata(ALLOW_UNVERIFIED_KEY, ProviderController.prototype.offer)).toBeUndefined();
  });

  it('allows public and invited applications and keeps both pending admin review even when Nafath is verified', async () => {
    const account: any = { id: 'p', email: 'p@example.com', isActive: true, providerProfile: null, nafathVerifiedAt: new Date() };
    const invitations = {
      claimForApplication: jest.fn(async () => ({
        id: 'invite-1',
        invitedBy: 'admin',
        destination: 'marketing',
      })),
    };
    const service = new ProviderService(
      { findOne: async () => account, update: async (_id, patch) => Object.assign(account, patch) } as never,
      {} as never,
      {} as never,
      { transaction: async (fn) => fn({ findOne: async () => account, update: async (_entity, _id, patch) => Object.assign(account, patch) }) } as never,
      { findOne: async () => null } as never,
      invitations as never,
    );
    const publicApp = await service.apply('p', {
      kind: 'general',
      destination: 'marketing',
      city: 'الرياض',
      requestedCategories: [],
      requestedServices: [],
      deliveryModes: ['online'],
    });
    expect(publicApp).toMatchObject({ status: 'pending', source: 'public', categories: [], onboardingVersion: 2 });

    account.providerProfile = null;
    const invitedApp = await service.apply('p', {
      kind: 'general',
      destination: 'marketing',
      city: 'الرياض',
      requestedCategories: [],
      requestedServices: [],
      deliveryModes: ['online'],
      invitationToken: 'signed-token',
    });
    expect(invitedApp).toMatchObject({
      status: 'pending',
      source: 'invitation',
      categories: [],
      invitedBy: 'admin',
      invitationId: 'invite-1',
      identityVerified: true,
    });
  });
});
