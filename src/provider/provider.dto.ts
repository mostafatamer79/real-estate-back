import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { Transform, Type, type TransformFnParams } from "class-transformer";
import type { DeliveryMode, ProviderDestination } from "./provider-profile";

export class ServiceGrantDto {
  @IsString() @MaxLength(80) category: string;
  @IsString() @MaxLength(120) service: string;
}

export class CreateProviderInvitationDto {
  @IsEmail() @MaxLength(320) email: string;
  @IsIn(["services", "marketing", "legal"])
  destination: ProviderDestination;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ArrayUnique()
  @IsString({ each: true })
  requestedCategories?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ServiceGrantDto)
  requestedServices?: ServiceGrantDto[];
}

export class ProviderApplicationDto {
  @IsOptional() @IsString() @MaxLength(2048) invitationToken?: string;
  @IsOptional()
  @IsIn(["services", "marketing", "legal"])
  destination?: ProviderDestination;
  @IsIn(["general", "notary"]) kind: "general" | "notary";
  @IsString() @MaxLength(100) city: string;
  @IsOptional() @IsString() @MaxLength(80) specializationId?: string;
  @IsOptional() @IsObject() registrationAnswers?: Record<string, unknown>;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ArrayUnique()
  @IsString({ each: true })
  requestedCategories?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ServiceGrantDto)
  requestedServices?: ServiceGrantDto[];
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @ArrayUnique()
  @IsIn(["online", "in_person"], { each: true })
  deliveryModes: DeliveryMode[];
  @IsOptional() @IsString() @MaxLength(100) licenseNumber?: string;
  @IsOptional() @IsString() @MaxLength(2048) licenseDocument?: string;
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  licenseIssueDate?: string;
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  licenseExpiryDate?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

export class ProviderReviewDto {
  @IsIn(["pending", "approved", "rejected", "suspended"]) status:
    | "pending"
    | "approved"
    | "rejected"
    | "suspended";
  @IsOptional()
  @IsIn(["services", "marketing", "legal"])
  destination?: ProviderDestination;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ArrayUnique()
  @IsString({ each: true })
  categories?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ServiceGrantDto)
  services?: ServiceGrantDto[];
  @IsOptional() @IsIn(["fixed", "percentage"]) agreementType?:
    | "fixed"
    | "percentage";
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  agreementValue?: number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  activationFee?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  minOffer?: number;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  maxOffer?: number;
  @IsOptional() @IsString() @MaxLength(2000) reviewNote?: string;
}

export class ProviderActivationInvoiceDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  amount: number;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
}

export class ProviderOfferDto {
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(9999999999) amount: number;
  @IsIn(["online", "in_person"]) deliveryMode: DeliveryMode;
  @Transform(({ value }: TransformFnParams): unknown =>
    typeof value === "string" ? value.trim() : value,
  )
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  note: string;
}

export class ProviderControlsDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  notaryPlatformFee?: number;
  @Transform(
    ({ obj, key }: TransformFnParams) => (obj as Record<string, unknown>)[key],
  )
  @IsBoolean()
  onlineAllCities: boolean;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  defaultCommissionPercent?: number;
}

export class ProviderAccountActionDto {
  @IsIn(["activate", "restrict", "archive"]) action:
    | "activate"
    | "restrict"
    | "archive";
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
}
