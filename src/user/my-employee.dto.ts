import { IsEnum, IsNumber, IsString, Matches, Max, MaxLength, Min } from "class-validator";
import { FinancialAgreementType } from "./user-entity";

export class MyEmployeeDto {
  @IsString() @Matches(/\S/) @MaxLength(100)
  firstName: string;

  @IsString() @Matches(/\S/) @MaxLength(100)
  lastName: string;

  @Matches(/^(?:05|\+?9665)\d{8}$/)
  phone: string;

  @Matches(/^\d{10}$/)
  nationalId: string;

  @IsEnum(FinancialAgreementType)
  financialAgreementType: FinancialAgreementType;

  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99999999.99)
  financialAgreementValue: number;
}
