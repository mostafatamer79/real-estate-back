import { BadRequestException } from "@nestjs/common";
import type { ManagementPackage } from "./management-package/management-package.entity";
import { SubscriptionType } from "./subscription.entity";

export function packageAmount(pkg: ManagementPackage, type?: SubscriptionType): number {
  if (pkg.isFree === true) return 0;
  const period = type === SubscriptionType.YEARLY ? "yearly" : "monthly";
  const raw = period === "yearly" ? pkg.yearlyPrice : pkg.monthlyPrice;
  const price = Number(raw);
  const scope = pkg.discountPeriod ?? "both";
  const discount = scope === "both" || scope === period ? Number(pkg.discount ?? 0) : 0;
  if (raw == null || !String(raw).trim() || !Number.isFinite(price) || price < 0 ||
      !Number.isFinite(discount) || discount < 0 || discount > 100) {
    throw new BadRequestException("Invalid package price");
  }
  const cents = Math.round(price * 100);
  const basisPoints = Math.round(discount * 100);
  return Math.round(cents * (10000 - basisPoints) / 10000) / 100;
}

export function subscriptionEnd(start: Date, type?: SubscriptionType, months?: number, days?: number | null) {
  const end = new Date(start);
  if (days != null) {
    if (!Number.isInteger(days) || days < 1 || days > 36500) {
      throw new BadRequestException("Invalid subscription duration");
    }
    end.setUTCDate(end.getUTCDate() + days);
    return end;
  }
  const count = type === SubscriptionType.YEARLY ? 12 : type === SubscriptionType.CUSTOM ? months : 1;
  if (!count || !Number.isInteger(count) || count < 1) {
    throw new BadRequestException("Invalid subscription months");
  }
  // Clamp month-end starts to the last day of the destination month.
  const day = end.getUTCDate();
  end.setUTCMonth(end.getUTCMonth() + count + 1, 0);
  end.setUTCDate(Math.min(day, end.getUTCDate()));
  return end;
}
