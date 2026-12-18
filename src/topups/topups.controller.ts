import {
  Body,
  Controller,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../accounts/jwt-auth.guard.js';
import type { AuthUser } from '../accounts/accounts.types.js';
import { TopUpsService } from './topups.service.js';
import type { TopUpRequest } from './topups.types.js';

interface AuthenticatedRequest extends Request {
  user: AuthUser;
}

@Controller('topups')
@UseGuards(JwtAuthGuard)
export class TopUpsController {
  constructor(
    private readonly topUpsService: TopUpsService,
  ) {}

  @Post()
  createTopUp(
    @Req() request: AuthenticatedRequest,
    @Body() body: TopUpRequest,
  ) {
    return this.topUpsService.topUp(
      request.user.sub,
      body,
    );
  }
}