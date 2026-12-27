import { IsString, Matches, MaxLength, IsEmail, IsOptional } from 'class-validator';

export class CreateOpinionDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  name: string;

  @IsEmail()
  @IsOptional()
  @MaxLength(255)
  email?: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(5000)
  message: string;
}
