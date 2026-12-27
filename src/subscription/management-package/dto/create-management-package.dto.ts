import {
  IsString,
  IsNumber,
  IsOptional,
  IsArray,
  IsBoolean,
  IsInt,
  Min,
  Max,
  IsIn,
  IsObject,
} from "class-validator";

export class CreateManagementPackageDto {
  @IsString()
  name: string;

  @IsNumber()
  @Min(0)
  yearlyPrice: number;

  @IsNumber()
  @Min(0)
  monthlyPrice: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  discount?: number;

  @IsOptional()
  @IsIn(["both", "monthly", "yearly"])
  discountPeriod?: "both" | "monthly" | "yearly";

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  @IsArray()
  @IsString({ each: true })
  administrations: string[];

  @IsOptional()
  @IsObject()
  departmentPrices?: Record<string, { monthly: number; yearly: number }>;

  @IsOptional()
  @IsNumber()
  @Min(0)
  employeeSeatMonthlyPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  employeeSeatYearlyPrice?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  services?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  isFree?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(36500)
  durationDays?: number | null;
}

export class UpdateManagementPackageDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  yearlyPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  monthlyPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  discount?: number;

  @IsOptional()
  @IsIn(["both", "monthly", "yearly"])
  discountPeriod?: "both" | "monthly" | "yearly";

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  features?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  administrations?: string[];

  @IsOptional()
  @IsObject()
  departmentPrices?: Record<string, { monthly: number; yearly: number }>;

  @IsOptional()
  @IsNumber()
  @Min(0)
  employeeSeatMonthlyPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  employeeSeatYearlyPrice?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  services?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  isFree?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(36500)
  durationDays?: number | null;
}
