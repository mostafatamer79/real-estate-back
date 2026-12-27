import {
  IsEnum,
  IsOptional,
  IsNumber,
  IsString,
  IsUUID,
  IsDate,
  Min,
  Max,
  IsBoolean,
  IsArray,
  IsInt,
} from 'class-validator';
import { PaymentMethod, SubscriptionType } from '../subscription.entity';
import { Type } from 'class-transformer';

export class CreateSubscriptionDto {
  @IsOptional()
  @IsUUID()
  propertyId?: string;

  @IsOptional()
  @IsUUID()
  unitId?: string;

  @IsOptional()
  @IsUUID()
  packageId?: string;

  @IsOptional()
  @IsString()
  departmentSlug?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  selectedDepartments?: string[];

  @IsOptional()
  @IsInt()
  @Min(0)
  employeeSeats?: number;

  @IsEnum(SubscriptionType)
  @IsOptional()
  subscriptionType?: SubscriptionType;

  @IsOptional()
  @IsNumber()
  @Min(1)
  customPeriodMonths?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  amount?: number;

  @Type(() => Date)
  @IsDate()
  startDate: Date;

  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(36500)
  freePeriodDays?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  paymentReference?: string;

  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  endDate?: Date;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsBoolean()
  noExpiry?: boolean;
}

export class UpdateSubscriptionDto {
  @IsOptional()
  @Type(() => Date)
  @IsDate()
  startDate?: Date;

  @IsOptional()
  @IsEnum(SubscriptionType)
  subscriptionType?: SubscriptionType;

  @IsOptional()
  @IsNumber()
  @Min(1)
  customPeriodMonths?: number;

  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @IsOptional()
  @IsNumber()
  @Min(0)
  amount?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  paymentReference?: string;

  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  endDate?: Date;

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsBoolean()
  noExpiry?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  selectedDepartments?: string[];

  @IsOptional()
  @IsInt()
  @Min(0)
  employeeSeats?: number;
}

export class CancelSubscriptionDto {
  @IsOptional()
  @IsString()
  cancellationReason?: string;
}
