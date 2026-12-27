import { Type } from 'class-transformer';
import { IsBoolean, IsIn } from 'class-validator';
import { IP_KEY } from '../default-info-content';

export class PolicyVisibilityDto {
  @IsIn(['terms', IP_KEY, 'all'])
  target: 'terms' | typeof IP_KEY | 'all';

  // Preserve the JSON value so implicit conversion cannot turn "false" into true.
  @Type(() => Object)
  @IsBoolean()
  visible: boolean;
}
