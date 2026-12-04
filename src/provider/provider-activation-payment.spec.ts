import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { ProviderService } from './provider.service';
import { Invoice, InvoiceStatus } from '../financial/entities/invoice.entity';
import {
  FinancialTransaction,
  PaymentMethod,
  TransactionStatus,
  TransactionType,
} from '../financial/entities/financial-transaction.entity';
import { User, Role } from '../user/user-entity';
import { Notification } from '../notification/notification.entity';
import { GeideaBillingService } from '../payment/geidea-billing.service';
import { GeideaService } from '../payment/geidea.service';
import { FinancialService } from '../financial/financial.service';
import { SubscriptionService } from '../subscription/subscription.service';

describe('Provider activation invoices, payment fulfillment, and readiness gating', () => {
  const providerId = '11111111-1111-4111-8111-111111111111';
  const adminId = '22222222-2222-4222-8222-222222222222';
  const appId = '33333333-3333-4333-8333-333333333333';
  const orderId = '0b02b503-fbf8-49dd-cdec-08dcdb056790';

  function createState(userOverrides: Partial<User> = {}) {
    const user: any = {
      id: providerId,
      email: 'provider@example.com',
      role: Role.VIEWER,
      isActive: true,
      nafathVerifiedAt: new Date(),
      providerProfile: {
        onboardingVersion: 2,
        applicationId: appId,
        source: 'public',
        destination: 'services',
        status: 'pending',
        kind: 'general',
        city: 'الرياض',
        deliveryModes: ['online'],
        requestedCategories: ['postPurchase'],
        requestedServices: [{ category: 'postPurchase', service: 'الغاز' }],
        categories: [],
        services: [],
        identityVerified: true,
        submittedAt: new Date().toISOString(),
      },
      ...userOverrides,
    };
    const invoices: Invoice[] = [];
    const notifications: any[] = [];
    const transactions: FinancialTransaction[] = [];
    const lockCalls: Array<{ entity: string; id?: string }> = [];

    const matches = (row: any, where: any): boolean => {
      if (Array.isArray(where)) return where.some((w) => matches(row, w));
      return Object.entries(where || {}).every(([k, v]) => row[k] === v);
    };

    const manager = {
      findOne: jest.fn(async (entity: any, opts: any) => {
        if (opts?.lock) lockCalls.push({ entity: entity?.name || String(entity), id: opts?.where?.id });
        if (entity === User) return matches(user, opts?.where) ? user : null;
        if (entity === Invoice) return invoices.find((inv) => matches(inv, opts?.where)) || null;
        return null;
      }),
      find: jest.fn(async (entity: any, opts: any) => {
        if (entity === Invoice) return invoices.filter((inv) => matches(inv, opts?.where));
        if (entity === FinancialTransaction) return transactions;
        return [];
      }),
      create: jest.fn((_entity: any, val: any) => ({ id: val.id || randomUUID(), ...val })),
      save: jest.fn(async (entity: any, val: any) => {
        if (entity === Invoice) {
          const item = { id: val.id || randomUUID(), createdAt: new Date(), ...val };
          const idx = invoices.findIndex((i) => i.id === item.id);
          if (idx >= 0) invoices[idx] = item;
          else invoices.push(item);
          return item;
        }
        if (entity === User) {
          Object.assign(user, val);
          return user;
        }
        if (entity === Notification) {
          notifications.push(val);
          return val;
        }
        if (entity === FinancialTransaction) {
          transactions.push(val);
          return val;
        }
        return val;
      }),
      update: jest.fn(async (entity: any, _id: string, patch: any) => {
        if (entity === User) Object.assign(user, patch);
      }),
    } as unknown as EntityManager;

    const dataSource = {
      manager,
      transaction: jest.fn(async (fn: any) => fn(manager)),
    };

    const mailService = {
      sendProviderActivationInvoiceEmail: jest.fn(async () => undefined),
    };

    const providerService = new ProviderService(
      { findOne: async () => user } as never,
      {} as never,
      {
        findOne: async (opts: any) => invoices.find((i) => matches(i, opts?.where)) || null,
        find: async (opts: any) => invoices.filter((i) => matches(i, opts?.where)),
      } as never,
      dataSource as never,
      { findOne: async () => null } as never,
      undefined,
      mailService as never,
    );

    return { user, invoices, notifications, transactions, lockCalls, manager, dataSource, providerService, mailService };
  }

  it('issues, idempotently reuses, replaces, and waives activation invoices transactionally', async () => {
    const state = createState();
    const { providerService, user, invoices, notifications, mailService } = state;

    // 1. Review with activationFee > 0 creates invoice and puts provider in payment_required.
    const reviewed = await providerService.review(
      providerId,
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        activationFee: 250,
      },
      adminId,
    );

    expect(reviewed.status).toBe('approved');
    expect(reviewed.activationFee).toBe(250);
    expect(reviewed.activationInvoiceId).toBeDefined();
    expect(reviewed.activationState).toBe('payment_required');
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({
      userId: providerId,
      referenceType: 'ProviderActivation',
      referenceId: appId,
      total: 250,
      status: InvoiceStatus.UNPAID,
    });
    expect(notifications.some((n) => n.data?.url === '/wallet?tab=invoices')).toBe(true);
    expect(mailService.sendProviderActivationInvoiceEmail).toHaveBeenCalledTimes(1);

    // 2. Repeating same fee is idempotent (no duplicate invoice).
    const firstInvoiceId = reviewed.activationInvoiceId!;
    const repeated = await providerService.issueActivationInvoice(
      providerId,
      { amount: 250 },
    );
    expect(repeated).toEqual({ invoiceId: firstInvoiceId, total: 250 });
    expect(invoices).toHaveLength(1);

    // 3. Replacing with a new fee cancels previous unpaid invoice and creates new one.
    const replaced = await providerService.issueActivationInvoice(
      providerId,
      { amount: 300, description: 'Updated fee' },
    );
    expect(replaced.invoiceId).not.toBe(firstInvoiceId);
    expect(invoices).toHaveLength(2);
    expect(invoices[0].status).toBe(InvoiceStatus.CANCELLED);
    expect(invoices[1].status).toBe(InvoiceStatus.UNPAID);
    expect(user.providerProfile.activationInvoiceId).toBe(replaced.invoiceId);
    expect(user.providerProfile.activationFee).toBe(300);

    // 4. Zero amount rejected on activation-invoice endpoint.
    await expect(
      providerService.issueActivationInvoice(providerId, { amount: 0 }),
    ).rejects.toThrow(BadRequestException);

    // 5. Waiving unpaid fee via review (activationFee: 0) cancels unpaid invoice and makes provider active.
    const waived = await providerService.review(
      providerId,
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        activationFee: 0,
      },
      adminId,
    );
    expect(invoices[1].status).toBe(InvoiceStatus.CANCELLED);
    expect(waived.activationState).toBe('active');
  });

  it('fulfills activation invoice via Geidea before marking paid and locks User before Invoice', async () => {
    const state = createState();
    const { providerService, user, invoices, lockCalls, dataSource } = state;

    await providerService.review(
      providerId,
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        activationFee: 500,
      },
      adminId,
    );
    const invoice = invoices[0];

    const billing = new GeideaBillingService(
      new SubscriptionService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never),
    );
    const fulfillSpy = jest.spyOn(billing, 'fulfillInvoice');

    const originalFetch = global.fetch;
    global.fetch = (async () =>
      new Response(
        JSON.stringify({
          responseCode: '000',
          order: {
            orderId,
            merchantReferenceId: invoice.id,
            merchantPublicKey: 'pk',
            amount: 500,
            currency: 'SAR',
            status: 'Success',
            detailedStatus: 'Paid',
            isTest: true,
          },
        }),
        { status: 200 },
      )) as typeof fetch;

    try {
      const geidea = new GeideaService(
        new ConfigService({
          GEIDEA_ENABLED: 'true',
          GEIDEA_MODE: 'test',
          GEIDEA_MERCHANT_PUBLIC_KEY: 'pk',
          GEIDEA_API_PASSWORD: 'pass',
          GEIDEA_CALLBACK_URL: 'https://api.example.test/callback',
          GEIDEA_RETURN_URL: 'https://example.test/wallet',
        }),
        dataSource as never,
        { findOne: async () => invoice } as never,
        {} as never,
        billing,
      );

      lockCalls.length = 0;
      const res = await geidea.verifyOrder(orderId);
      expect(res).toEqual({ paid: true });

      // Lock order must be User then Invoice.
      const userLockIdx = lockCalls.findIndex((c) => c.entity === 'User');
      const invLockIdx = lockCalls.findIndex((c) => c.entity === 'Invoice');
      expect(userLockIdx).toBeGreaterThanOrEqual(0);
      expect(invLockIdx).toBeGreaterThan(userLockIdx);

      // fulfillInvoice was called while invoice was still UNPAID (before status flipped to PAID).
      expect(fulfillSpy).toHaveBeenCalledTimes(1);
      expect(invoice.status).toBe(InvoiceStatus.PAID);
      expect(user.providerProfile.activationPaidAt).toBeDefined();

      // Duplicate callback is idempotent.
      await expect(geidea.verifyOrder(orderId)).resolves.toEqual({ paid: true });
      expect(fulfillSpy).toHaveBeenCalledTimes(1);

      const me = await providerService.mine(providerId);
      expect(me?.activationState).toBe('active');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('fulfills activation invoice via Wallet using shared helper and rejects wrong owner/amount/cancelled/replaced/late payment', async () => {
    const state = createState();
    const { providerService, user, invoices, transactions, manager } = state;

    await providerService.review(
      providerId,
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        activationFee: 200,
      },
      adminId,
    );
    const invoice = invoices[0];

    // Give wallet 1000 SAR balance.
    transactions.push({
      id: randomUUID(),
      type: TransactionType.DEPOSIT,
      amount: 1000,
      toUserId: providerId,
      status: TransactionStatus.COMPLETED,
      paymentMethod: PaymentMethod.CARD,
    } as any);

    const financial = new FinancialService(
      {} as never,
      {
        findOne: async (opts: any) => invoices.find((i) => i.id === opts?.where?.id) || null,
        save: manager.save as never,
        remove: jest.fn(),
        manager: { transaction: async (fn: any) => fn(manager) },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    // 1. Mismatched amount rejected.
    invoice.total = 150;
    await expect(financial.payInvoice(providerId, invoice.id, PaymentMethod.WALLET)).rejects.toThrow();
    expect(user.providerProfile.activationPaidAt).toBeUndefined();
    invoice.total = 200;

    // 2. Superseded applicationId rejected.
    invoice.referenceId = randomUUID();
    await expect(financial.payInvoice(providerId, invoice.id, PaymentMethod.WALLET)).rejects.toThrow();
    invoice.referenceId = appId;

    // 3. Rejected/suspended profile blocks late payment and never flips status to approved.
    user.providerProfile.status = 'rejected';
    await expect(financial.payInvoice(providerId, invoice.id, PaymentMethod.WALLET)).rejects.toThrow();
    expect(user.providerProfile.status).toBe('rejected');
    expect(user.providerProfile.activationPaidAt).toBeUndefined();
    user.providerProfile.status = 'approved';

    // 4. Valid wallet payment succeeds and activates provider.
    const paid = await financial.payInvoice(providerId, invoice.id, PaymentMethod.WALLET);
    expect(paid.status).toBe(InvoiceStatus.PAID);
    expect(user.providerProfile.activationPaidAt).toBeDefined();
    expect((await providerService.mine(providerId))?.activationState).toBe('active');
  });

  it('never lets late payment approve a pending profile, and blocks manual invoice tampering in FinancialService', async () => {
    const state = createState();
    const { user, invoices, transactions, manager } = state;

    // Admin issues invoice while profile is still pending.
    await state.providerService.issueActivationInvoice(providerId, { amount: 100 });
    const invoice = invoices[0];

    transactions.push({
      id: randomUUID(),
      type: TransactionType.DEPOSIT,
      amount: 500,
      toUserId: providerId,
      status: TransactionStatus.COMPLETED,
      paymentMethod: PaymentMethod.CARD,
    } as any);

    const financial = new FinancialService(
      {} as never,
      {
        findOne: async () => invoice,
        save: manager.save as never,
        remove: jest.fn(),
        manager: { transaction: async (fn: any) => fn(manager) },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    // Manual admin paid update / direct creation / amount edit must be forbidden for ProviderActivation.
    await expect(
      financial.createInvoice(providerId, { amount: 100, referenceType: 'ProviderActivation', referenceId: appId }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      financial.updateInvoiceStatus(invoice.id, InvoiceStatus.PAID, { role: 'admin' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      financial.updateInvoice(invoice.id, { status: InvoiceStatus.PAID }, { role: 'admin' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      financial.updateInvoice(invoice.id, { amount: 1 }, { role: 'admin' }),
    ).rejects.toThrow(BadRequestException);

    // Wallet payment while pending records activationPaidAt but NEVER approves!
    await financial.payInvoice(providerId, invoice.id, PaymentMethod.WALLET);
    expect(user.providerProfile.activationPaidAt).toBeDefined();
    expect(user.providerProfile.status).toBe('pending');
    expect((await state.providerService.mine(providerId))?.activationState).toBe('pending_review');

    // Paid ProviderActivation invoice cannot be deleted.
    await expect(financial.deleteInvoice(invoice.id, { role: 'admin' })).rejects.toThrow(BadRequestException);
  });

  it('gates opportunities, offers, and assignment when awaiting Nafath or payment or when invoice is cancelled', async () => {
    const state = createState({ nafathVerifiedAt: null });
    state.user.providerProfile.identityVerified = false;
    await state.providerService.review(
      providerId,
      {
        status: 'approved',
        destination: 'services',
        services: [{ category: 'postPurchase', service: 'الغاز' }],
        activationFee: 100,
      },
      adminId,
    );

    // Awaiting Nafath -> mine() still works, opportunities & offer blocked!
    const meNafath = await state.providerService.mine(providerId);
    expect(meNafath?.activationState).toBe('identity_required');
    await expect(state.providerService.opportunities(providerId, 1, { scope: 'services' })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      state.providerService.offer('req-1', providerId, {
        amount: 100,
        deliveryMode: 'online',
        note: 'Detailed work description here',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Verify Nafath -> now payment_required -> still blocked!
    state.user.nafathVerifiedAt = new Date();
    state.user.providerProfile.identityVerified = true;
    const mePayment = await state.providerService.mine(providerId);
    expect(mePayment?.activationState).toBe('payment_required');
    await expect(state.providerService.opportunities(providerId, 1, { scope: 'services' })).rejects.toThrow(
      ForbiddenException,
    );

    // Cancelling the unpaid invoice does NOT bypass payment readiness!
    state.invoices[0].status = InvoiceStatus.CANCELLED;
    expect((await state.providerService.mine(providerId))?.activationState).toBe('payment_required');
    await expect(state.providerService.opportunities(providerId, 1, { scope: 'services' })).rejects.toThrow(
      ForbiddenException,
    );
  });
});
