import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Invoice, InvoiceStatus } from '../financial/entities/invoice.entity';
import { FinancialTransaction, PaymentMethod, TransactionStatus, TransactionType } from '../financial/entities/financial-transaction.entity';
import { Subscription, SubscriptionStatus, PaymentMethod as SubscriptionPaymentMethod } from '../subscription/subscription.entity';
import { SubscriptionService } from '../subscription/subscription.service';
import { User } from '../user/user-entity';
import {
  PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE,
  fulfillProviderActivationInvoice,
} from '../provider/provider-activation-invoice';

export const GEIDEA_TOPUP = 'GeideaWalletTopup';
export const GEIDEA_SUBSCRIPTION = 'GeideaSubscription';

@Injectable()
export class GeideaBillingService {
  constructor(private readonly subscriptions: SubscriptionService) {}

  async prepare(params: { subscriptionId?: string; walletTopupAmount?: number }, user: { id: string }, manager: EntityManager): Promise<Invoice> {
    if (params.walletTopupAmount !== undefined) throw new BadRequestException('Direct payment only; platform top-ups are disabled');
    if (params.subscriptionId) {
      const subscription = await manager.findOne(Subscription, {
        where: { id: params.subscriptionId }, lock: { mode: 'pessimistic_write' },
      });
      if (!subscription) throw new NotFoundException('Subscription not found');
      if (subscription.userId !== user.id) throw new ForbiddenException('You do not have permission to pay this subscription');
      if (subscription.status !== SubscriptionStatus.PENDING) throw new BadRequestException('Subscription is not payable');
      const total = Number(subscription.amount);
      if (!Number.isFinite(total) || total <= 0) throw new BadRequestException('Invalid subscription amount');
      const existing = await manager.findOne(Invoice, {
        where: { referenceType: GEIDEA_SUBSCRIPTION, referenceId: subscription.id, userId: user.id, status: InvoiceStatus.UNPAID },
      });
      if (existing) {
        if (Number(existing.total) !== total) throw new BadRequestException('Subscription amount changed; contact support');
        return existing;
      }
      return manager.save(Invoice, {
        userId: user.id, amount: total, total, tax: 0, serviceFee: 0,
        referenceType: GEIDEA_SUBSCRIPTION, referenceId: subscription.id,
        status: InvoiceStatus.UNPAID, description: 'دفع الاشتراك عبر جيديا',
      });
    }
    throw new BadRequestException('Direct payment only; platform top-ups are disabled');
  }

  async payableSubscription(invoice: Invoice, manager: EntityManager, lock = false): Promise<Subscription> {
    if (!invoice.referenceId) throw new BadRequestException('Missing subscription reference');
    if (!Number.isFinite(Number(invoice.total)) || Number(invoice.total) <= 0) {
      throw new BadRequestException('Invalid subscription amount');
    }
    const subscription = await manager.findOne(Subscription, {
      where: { id: invoice.referenceId }, lock: lock ? { mode: 'pessimistic_write' } : undefined,
    });
    if (!subscription || subscription.userId !== invoice.userId) throw new BadRequestException('Invalid subscription owner');
    if (Number(subscription.amount) !== Number(invoice.total)) throw new BadRequestException('Subscription amount does not match');
    if (subscription.status !== SubscriptionStatus.PENDING) throw new BadRequestException('Subscription is no longer payable');
    return subscription;
  }

  async fulfillInvoice(invoice: Invoice, orderId: string, manager: EntityManager): Promise<void> {
    if (invoice.referenceType === GEIDEA_TOPUP) {
      const owner = await manager.findOne(User, { where: { id: invoice.userId }, lock: { mode: 'pessimistic_write' } });
      if (!owner || invoice.referenceId !== invoice.userId) throw new BadRequestException('Invalid top-up owner');
      await manager.save(FinancialTransaction, {
        type: TransactionType.DEPOSIT, amount: invoice.total, toUserId: invoice.userId,
        status: TransactionStatus.COMPLETED, paymentMethod: PaymentMethod.CARD,
        referenceType: 'geidea_wallet_topup', referenceId: invoice.id,
        description: 'شحن المحفظة عبر جيديا', commissionBreakdown: { geideaOrderId: orderId },
      });
      return;
    }
    if (invoice.referenceType === GEIDEA_SUBSCRIPTION) {
      const subscription = await this.payableSubscription(invoice, manager, true);
      await this.subscriptions.activateVerifiedPayment(subscription.id, invoice.userId, orderId, SubscriptionPaymentMethod.CREDIT_CARD, manager);
    }
    if (invoice.referenceType === PROVIDER_ACTIVATION_INVOICE_REFERENCE_TYPE) {
      await fulfillProviderActivationInvoice(manager, invoice);
    }
    await this.recordPayment(invoice.id, invoice.userId, Number(invoice.total), orderId, manager);
  }

  async recordPayment(referenceId: string, userId: string, amount: number, orderId: string, manager: EntityManager): Promise<void> {
    await manager.save(FinancialTransaction, {
      type: TransactionType.EXPENSE, amount, fromUserId: userId, status: TransactionStatus.COMPLETED,
      paymentMethod: PaymentMethod.CARD, referenceType: 'geidea_payment', referenceId,
      description: 'دفعة إلكترونية عبر جيديا', commissionBreakdown: { geideaOrderId: orderId },
    });
  }
}
