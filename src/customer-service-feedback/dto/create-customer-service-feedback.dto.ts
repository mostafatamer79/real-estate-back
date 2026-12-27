import { Matches, ValidateIf, IsEmail, IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { CustomerServiceContactMethod, CustomerServiceFeedbackType } from '../entities/customer-service-feedback.entity';

export class CreateCustomerServiceFeedbackDto {
  @IsString()
  @MaxLength(120)
  name: string;

  @IsEnum(CustomerServiceContactMethod)
  contactMethod: CustomerServiceContactMethod;

  @ValidateIf(dto => dto.contactMethod === 'email')
  @IsEmail()
  email?: string;

  @ValidateIf(dto => dto.contactMethod === 'phone')
  @Matches(/^\+?[0-9٠-٩][0-9٠-٩ -]{5,38}[0-9٠-٩]$/)
  @MaxLength(40)
  phoneNumber?: string;

  @IsString()
  @Matches(/\S/)
  question: string;

  @IsOptional()
  @IsEnum(CustomerServiceFeedbackType)
  type?: CustomerServiceFeedbackType;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  pagePath?: string;
}

