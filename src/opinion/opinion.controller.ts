import { Controller, Get, Post, Body, Param, Patch } from '@nestjs/common';
import { OpinionService } from './opinion.service';
import { CreateOpinionDto } from './dto/create-opinion.dto';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorators';
import { Role } from '../user/user-entity';

@Controller('opinions')
export class OpinionController {
  constructor(private readonly opinionService: OpinionService) {}

  @Public()
  @Post()
  create(@Body() createOpinionDto: CreateOpinionDto) {
    return this.opinionService.create(createOpinionDto);
  }

  @Roles([Role.ADMIN])
  @Get()
  findAll() {
    return this.opinionService.findAll();
  }

  @Roles([Role.ADMIN])
  @Patch(':id/read')
  markAsRead(@Param('id') id: string) {
    return this.opinionService.markAsRead(id);
  }
}
