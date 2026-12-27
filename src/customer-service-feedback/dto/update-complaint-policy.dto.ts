import { IsString, Matches, MaxLength } from 'class-validator';

export class UpdateComplaintPolicyDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(2000)
  procedureAr: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(2000)
  procedureEn: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(250)
  timeframeAr: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(250)
  timeframeEn: string;
}
